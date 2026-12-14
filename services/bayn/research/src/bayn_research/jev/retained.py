"""Adapters for three byte-pinned private research archives, never the sealed panel or a live DB."""

from __future__ import annotations

import hashlib
import json
import math
import re
import tarfile
from collections import Counter
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zipfile import ZipFile

from .calibration import Episode
from .features import Bar, Tape, is_equity, quant_features, semantic_state
from .questions import wire
from .replay import Context

NATIVE_SHA = "91f2a996880c450becc653e439adf754ee3dfdf1a61e8827691636eac70e8607"
DECISIONS_SHA = "f33683ef18b634788ada838d26fdcf1010229ea9dcfdb5044c0aed8748e8b38f"
BUNDLE_SHA = "f2ad56a77e8d57ae6dac718a39dcb65aba9275619c06260dc26a17298f2fd109"
CONTRIBUTIONS_SHA = "275dcdc6cbf30ea51028a9d0b249a9ac500829b6c7ac5fb539d783d3565bbf05"
V44 = "a6b1d3f53ffefeb407e82c2821c7843f4ff0c952ff66ebf714d30aa24f6257f1"
# These are the four regular v44 sessions before calibration-inventory's exclusive Dec 7 boundary.
DEV = ("2026-11-24", "2026-11-25", "2026-12-02", "2026-12-03")
_DATE = re.compile(rb'"session_date":\s*"([0-9-]+)"')


def verify(path: Path, expected: str) -> None:
    with path.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != expected:
            raise ValueError(f"SHA-256 mismatch: {path.name}")


def export_decisions(archive: Path, output: Path) -> None:
    verify(archive, NATIVE_SHA)
    with ZipFile(archive) as z, output.open("xb") as stream:
        for name in z.namelist():
            if name.startswith("decisions/"):
                stream.write(z.read(name) + b"\n")
    verify(output, DECISIONS_SHA)


def contribution_counts(archive: Path) -> dict:
    verify(archive, CONTRIBUTIONS_SHA)
    with tarfile.open(archive) as files:
        readback = json.load(files.extractfile("jev-v44-question-contribution-readback.json"))
    totals = {key: sum(row[key] for row in readback["rows"]) for key in readback["totals"]}
    if totals != readback["totals"]:
        raise ValueError("Inconsistent obstruction audit")
    return {"proposals": sum(row["proposals"] for row in readback["rows"]), **totals, "strata": readback["rows"]}


def _member(files: tarfile.TarFile, name: str) -> bytes:
    data = files.extractfile("./" + name).read()
    digest = hashlib.sha256(data).hexdigest()
    if f"{digest}  {name}" not in files.extractfile("./SHA256SUMS.txt").read().decode().splitlines():
        raise ValueError("Member digest mismatch")
    return data


def _development(records: list[bytes]) -> list[dict]:
    dev = []
    for record in records:
        dates = _DATE.findall(record)
        if len(dates) != 1:
            raise ValueError("Missing or ambiguous session date")
        date = dates[0].decode()
        if date in DEV:
            row = json.loads(record)
            if row["session_date"] != date:
                raise ValueError("Mismatched session")
            dev.append(row)
    return dev


def _open(date: str) -> datetime:
    # The allowlisted dates are full EST sessions.
    return datetime.fromisoformat(date + "T14:30:00Z")


def _minute(date: str, cut: str) -> int:
    seconds = (datetime.fromisoformat(cut) - _open(date)).total_seconds()
    if seconds % 60:
        raise ValueError("Expected a minute boundary")
    return int(seconds // 60)


def _tapes(files: tarfile.TarFile) -> dict[str, Tape]:
    tapes: dict[str, Tape] = {d: {} for d in DEV}
    for name in ("bars_10_sessions.tsv", "etf_bars_10_sessions.tsv"):
        for line in _member(files, name).splitlines():
            date, _, payload = line.partition(b"\t")
            if (day := date.decode()) not in tapes:
                continue
            symbol, start, *values, _trades = payload.decode().split("\t")
            end = _minute(day, start) + 1
            if not 1 <= end <= 390:
                continue
            bars = tapes[day].setdefault(symbol, {})
            if end in bars:
                raise ValueError("Duplicate or conflicting bar")
            bars[end] = Bar(*map(float, values))
    return tapes


def export_projections(archive: Path, pages: Path, digest: str, output: Path) -> None:
    """Rebuild the v44 window. Node must match both the proposal ID and bars hash before labeling."""
    verify(archive, BUNDLE_SHA)
    verify(pages, digest)
    with tarfile.open(archive) as files:
        tapes = _tapes(files)
    data = json.loads(pages.read_bytes())
    originals = {(c["symbol"], c["windowEndAt"]): c for c in (row["chart"] for row in data["original"]["rows"])}
    meters = {r["id"]: int(r["chart_tokens"]) for page in data["meters"] for r in page["rows"]}
    with output.open("x") as out:
        for page in data["proposals"]:
            for row in page["rows"]:
                v = row["proposal"]
                symbol, cut = v["symbol"], v["sourceEndAt"]
                day = cut[:10]
                end = _minute(day, cut)
                bars = [
                    {
                        "minuteBeforeWindowEnd": end - i + 1,
                        "open": b.open,
                        "high": b.high,
                        "low": b.low,
                        "close": b.close,
                        "volume": b.volume,
                    }
                    for i, b in sorted(tapes[day][symbol].items())
                    if end - 30 < i <= end
                ]
                source = originals.get((symbol, cut), {"symbol": symbol, "windowEndAt": cut, "bars": bars})
                out.write(wire({**row, "source": source, "chartTokens": meters.pop(v["proposalId"])}) + "\n")
    if meters:
        raise ValueError("Unmatched chart metering")


Deliveries = dict[str, dict[int, tuple[datetime, Bar]]]


def first_prints(pages: list[dict]) -> dict[str, Deliveries]:
    """Use the earliest ingested version per event minute, not the backfilled historical close."""
    days: dict[str, Deliveries] = {d: {} for d in DEV}
    for page in pages:
        for row in page["rows"]:
            symbol = row["symbol"]
            if not is_equity(symbol):
                raise ValueError("Expected equity first prints")
            for epoch, seen_ms, values in row["bars"]:
                start = datetime.fromtimestamp(epoch, UTC)
                day = start.date().isoformat()
                end = _minute(day, start.isoformat()) + 1
                # Require the entire reported millisecond to have passed.
                available = datetime.fromtimestamp(int(seen_ms) // 1000, UTC) + timedelta(
                    milliseconds=int(seen_ms) % 1000 + 1
                )
                bars = days[day].setdefault(symbol, {})
                if end in bars or not 1 <= end <= 390 or available < start + timedelta(minutes=1):
                    raise ValueError("Invalid first print")
                bars[end] = (available, Bar(*values))
    return days


def as_of(deliveries: Deliveries, observed: datetime) -> Tape:
    return {
        symbol: {i: b for i, (seen, b) in sorted(bars.items()) if seen <= observed}
        for symbol, bars in deliveries.items()
    }


def _selected_answers(decision: dict, symbol: str, setup: str) -> dict[str, float]:
    (record,) = [a for a in decision["resolved_answers"] if a["symbol"] == symbol]
    features = {}
    for name, suffix in (
        ("setup.noul", "confirmed"),
        ("stop.noul", "stop_invalidates"),
        ("target_obstructed.noul", "target_obstructed"),
    ):
        answer = record["answers"][f"equity_{setup.lower()}_{suffix}"]
        if answer["type"] != "noul":
            raise ValueError("Expected Noul")
        features[name] = answer["noul"]
    for structure in ("support", "resistance", "base"):
        presence = record["visualAnswers"][structure + "_present"]
        region = record["visualAnswers"][structure + "_region"]
        if presence["type"] != "noul" or region["type"] != "box":
            raise ValueError("Expected a native presence and region pair")
        features[structure + "_present"] = presence["noul"]
        features[structure + "_region.confidence"] = region["confidence"]
    return features


def _observation(d: dict, fill: dict, tape: Tape, labels: dict) -> Episode:
    symbol, side, day = fill["symbol"], fill["side"], fill["session_date"]
    plan = d["exit_policy"]["plans"][symbol]
    levels = plan["levels"]
    setup = levels["source"]["setup"]
    if (
        d["selected_symbols"] != [symbol]
        or day != d["session_date"]
        or setup != fill["setup"]
        or d["range_end_at"] != levels["sourceEndAt"]
        or d["range_end_at"] != fill["range_end_at"]
        or d["strategy_protocol_hash"] != V44
        or d["sd_schema_version"] != "bayn.jev-entry-target.v7"
        or d["protocol_version"] != fill["protocol_version"]
        or d["protocol_version"] != "bayn.jev.protocol.v44"
    ):
        raise ValueError("Episode is not bound to the selected v44 setup")
    if side == "SHORT" and plan["schemaVersion"] == "bayn.jev-short-funded-exit-plan.v1":
        gain, loss = int(plan["estimatedTargetPnlMicros"]), -int(plan["estimatedStopPnlMicros"])
        entry = int(levels["minimumEntryPriceMicros"])
    elif side == "LONG" and plan["schemaVersion"] == "bayn.jev-funded-exit-plan.v4":
        cost = int(plan["acquisitionCostMicros"])
        gain, loss = int(plan["estimatedTargetNetMicros"]) - cost, cost - int(plan["estimatedStopNetMicros"])
        entry = int(levels["maximumEntryPriceMicros"])
    else:
        raise ValueError("Wrong side")
    (quote,) = [q for q in d["obs_quotes"] if q["symbol"] == symbol]
    at = datetime.fromisoformat
    if (
        quote["feed"] != "iex"
        or not at(quote["event_at"]) <= at(quote["ingested_at"]) <= at(d["observed_at"])
        or not at(d["range_end_at"]) <= at(d["observed_at"]) <= at(d["decided_at"])
    ):
        raise ValueError("Unwitnessed price cut")
    if not math.isclose(fill["net_pnl_usd"], fill["gross_pnl_usd"] - fill["est_reg_fee_usd"], abs_tol=1e-8):
        raise ValueError("Unresolved estimated fee basis")
    if not math.isclose(gain / loss, fill["modeled_rr"]) or fill["equity_usd"] <= 0:
        raise ValueError("Invalid payoff basis")
    ref = labels[levels["proposalId"]]
    if day == DEV[0] and (not ref["selected"] or ref["decisionHash"] != d["decision_hash"]):
        raise ValueError("Unmatched native decision")
    if (
        (ref["symbol"], ref["cut"], ref["side"], ref["setup"]) != (symbol, d["range_end_at"], side, setup)
        or int(ref["gainMicros"]) != gain
        or int(ref["lossMicros"]) != loss
        or int(ref["entryMicros"]) != entry
        or ref["targetMicros"] != levels["profitLimitPriceMicros"]
    ):
        raise ValueError("Mismatched proposal or payoff")
    quant = quant_features(
        tape,
        symbol=symbol,
        side=side,
        minute=_minute(day, d["range_end_at"]),
        bid_depth=quote["bid_size"] * 1_000_000_000 / int(plan["maximumQuantityAtoms"]),
        gain=gain,
        loss=loss,
        entry=entry,
        target=int(levels["profitLimitPriceMicros"]),
        obstruction=ref["reference"]["status"],
    )
    row = Episode(
        levels["proposalId"],
        symbol,
        at(d["decided_at"]),
        at(fill["ent_ts"]),
        at(fill["ext_ts"]),
        _open(day) + timedelta(minutes=390),
        gain,
        loss,
        _selected_answers(d, symbol, setup),
        quant,
        fill["net_pnl_usd"] / fill["equity_usd"],
    )
    if not math.isclose(quant["g1"], fill["bid_depth_cov"]):
        raise ValueError("Conflicting bid coverage")
    if row.support < 0.7:
        raise ValueError("Selected setup does not pass the retained structural gates")
    if (row.jev["setup.noul"], row.jev["stop.noul"], row.jev["target_obstructed.noul"]) != (
        ref["confirmation"],
        ref["stop"],
        ref["obstruction"],
    ) or ("bidDepth" in ref and not math.isclose(quant["g1"], ref["bidDepth"])):
        raise ValueError("Receipt conflicts with selected answers or depth")
    return row


def be30_path(row: Episode, fill: dict, tape: Tape) -> str:
    """Observed excursion/revisit only. No fill, stop conversion, P&L claim or feature."""
    if fill["n_entry_fills"] != 1 or fill["n_exit_fills"] != 1:
        return "multiple_fills"
    opening = _open(row.session)
    first = math.ceil((row.filled - opening).total_seconds() / 60) + 1
    last = math.floor((row.closed - opening).total_seconds() / 60)
    bars = tape[row.symbol]
    if first > last or any(i not in bars for i in range(first, last + 1)):
        return "no_complete_path"
    entry = fill["ent_vwap"]
    long = fill["side"] == "LONG"
    armed = False
    for i in range(first, last + 1):
        bar = bars[i]
        if armed and (bar.low <= entry if long else bar.high >= entry):
            return "later_revisit"
        move = bar.high - entry if long else entry - bar.low
        if move * 10000 >= 30 * entry:
            armed = True
    return "armed_only" if armed else "not_armed"


def development(
    archive: Path, audit: dict, projection: dict, prints: list[dict]
) -> tuple[list[Episode], dict[str, Context], dict]:
    verify(archive, BUNDLE_SHA)
    if audit["schemaVersion"] != "bayn.jev-obstruction-audit.v1" or audit["sha256"] != DECISIONS_SHA:
        raise ValueError("Unbound obstruction evidence")
    if projection["schemaVersion"] != "bayn.jev-obstruction-projection.v1":
        raise ValueError("Expected proposal projections")
    labels = {r["proposalId"]: r for r in audit["rows"] + projection["rows"]}
    if len(labels) != audit["summary"]["proposals"] + projection["summary"]["proposals"]:
        raise ValueError("Missing or repeated native evidence")
    with tarfile.open(archive) as files:
        # This byte-pinned pretty-printed array has one two-space-indented object per episode.
        # Select by date before decoding any values. Never use future_bars or the Dec 11 files.
        records = re.findall(rb"^  \{\n.*?^  \}", _member(files, "episodes_all_10_sessions.json"), re.M | re.S)
        fills = _development(records)
        decisions = _development(_member(files, "decisions.jsonl").splitlines())
    deliveries = first_prints(prints)
    index = {d["cycle_id"]: d for d in decisions}
    if len(index) != len(decisions) or len({e["cycle_id"] for e in fills}) != len(fills):
        raise ValueError("Ambiguous decision join")
    counts = Counter(decisions=len(index), fills=len(fills))
    rows = []
    contexts = {}
    for fill in fills:
        d = index[fill["cycle_id"]]
        # An ex-ante clock restriction, independent of when a position actually closed.
        if _minute(d["session_date"], d["range_end_at"]) > 370:
            counts["within_last_twenty_minutes"] += 1
            continue
        bars = deliveries[fill["session_date"]]
        available = as_of(bars, datetime.fromisoformat(d["observed_at"]))
        row = _observation(d, fill, available, labels)
        counts["be30_" + be30_path(row, fill, as_of(bars, row.closed))] += 1
        state = semantic_state(fill["side"], fill["setup"], row.quant)
        contexts[row.key] = Context(state, labels[row.key]["image"])
        if (row.jev["setup.noul"], row.jev["stop.noul"], row.jev["target_obstructed.noul"]) != (
            fill["confirmed"],
            fill["stop_invalidates"],
            fill["target_obstructed"],
        ):
            counts["flattened_answers_differ"] += 1
        rows.append(row)
    if tuple(sorted({r.session for r in rows})) != DEV:
        raise ValueError("Incomplete Dev coverage")
    return rows, contexts, dict(counts)
