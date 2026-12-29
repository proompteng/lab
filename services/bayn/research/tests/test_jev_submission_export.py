from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any

import pytest

from bayn_research.jev.quote_entry_calibration import SelectedDecision, parse_iso_utc_ns
from bayn_research.jev.submission_export import export_orders, reconcile

DECIDED = "2026-01-12T15:00:00.000Z"
AT = datetime.fromisoformat(DECIDED).astimezone(UTC)
ORDER = SelectedDecision(
    session="2026-01-12",
    decided=DECIDED,
    decided_ns=parse_iso_utc_ns(DECIDED),
    symbol="AAPL",
    side="LONG",
    shares=51,
    limit_micros=100_050_000,
    stop_micros=99_500_000,
    stop_limit_micros=99_450_000,
    target_micros=100_900_000,
    setup="BASE_BREAKOUT",
    modeled_gain_micros=None,
    modeled_loss_micros=None,
)


def _receipt(sel: SelectedDecision = ORDER, **fields: Any) -> dict[str, Any]:
    return {
        "plan_shares": Decimal(sel.shares),
        "levels": {
            "symbol": sel.symbol,
            "source": {"setup": sel.setup},
            "sourceEndAt": DECIDED,
            ("maximumEntryPriceMicros" if sel.side == "LONG" else "minimumEntryPriceMicros"): str(sel.limit_micros),
            "stopPriceMicros": str(sel.stop_micros),
            "stopLimitPriceMicros": str(sel.stop_limit_micros),
            "profitLimitPriceMicros": str(sel.target_micros),
        },
        "symbol": sel.symbol,
        "session": ORDER.session,
        "decided": DECIDED,
        "strategy_protocol_hash": "a" * 64,
        "cycle_state": "COMPLETED",
        "disposition": "PLANNED",
        "reason": None,
        "intentions": 1,
        "has_intent": True,
        "intent_state": "TERMINAL",
        "outcome": "FILLED",
        "intent_at": AT + timedelta(milliseconds=40),
        "submitted_at": AT + timedelta(seconds=1),
        "accepted_at": AT + timedelta(milliseconds=1245, microseconds=123),
        "cancel_at": None,
        "shares": Decimal(50),
        "side": "BUY",
        "matches_intent": True,
        "entry_price": Decimal(100_010_000),
        "stop_price": Decimal(99_500_000),
        "stop_limit": Decimal(99_450_000),
        "target": Decimal(100_900_000),
        "fill_count": 2,
        "filled": Decimal(50),
        "first_fill": AT + timedelta(milliseconds=1122),
        **fields,
    }


def test_repriced_multifill_is_full_at_submitted_size() -> None:
    [order] = reconcile([ORDER], [_receipt()])
    assert order == {
        "session": ORDER.session,
        "symbol": ORDER.symbol,
        "side": "LONG",
        "decided": DECIDED,
        "intentAt": "2026-01-12T15:00:00.04+00:00",
        "submittedAt": "2026-01-12T15:00:01+00:00",
        "acceptedAt": "2026-01-12T15:00:01.245123+00:00",
        "cancelStartedAt": None,
        "outcome": "FILLED",
        "shares": 50,
        "filledShares": 50,
        "fillCount": 2,
        "limitMicros": 100_010_000,
        "stopMicros": 99_500_000,
        "stopLimitMicros": 99_450_000,
        "targetMicros": 100_900_000,
    }


@pytest.mark.parametrize("filled", [0, 17])
def test_preserve_short_cancel_and_actual_partial_quantity(filled: int) -> None:
    order = replace(
        ORDER,
        side="SHORT",
        stop_micros=100_500_000,
        stop_limit_micros=100_550_000,
        target_micros=99_100_000,
        setup="RESISTANCE_REJECTION",
    )
    row = _receipt(
        order,
        side="SELL",
        stop_price=Decimal(100_500_000),
        stop_limit=Decimal(100_550_000),
        target=Decimal(99_100_000),
        outcome="CANCELED",
        cancel_at=AT + timedelta(seconds=4),
        filled=Decimal(filled),
        fill_count=int(filled > 0),
        first_fill=AT + timedelta(seconds=2) if filled else None,
    )
    [wire] = reconcile([order], [row])
    assert wire["side"] == "SHORT"
    assert wire["filledShares"] == filled
    assert wire["cancelStartedAt"] == "2026-01-12T15:00:04+00:00"


def test_only_verified_planner_blocks_may_have_no_submission() -> None:
    blocked = _receipt(
        cycle_state="BLOCKED",
        disposition="BLOCKED",
        reason="INSUFFICIENT_SELL_LIQUIDITY",
        intentions=0,
        has_intent=False,
    )
    assert reconcile([ORDER], [blocked]) == []
    for change in ({"reason": None}, {"intentions": 1}, {"has_intent": True}, {"cycle_state": "PENDING"}):
        with pytest.raises(ValueError, match="blocked plan"):
            reconcile([ORDER], [blocked | change])
    with pytest.raises(ValueError, match="Missing plans"):
        reconcile([ORDER], [])
    with pytest.raises(ValueError, match="Duplicate"):
        reconcile([ORDER], [_receipt(), _receipt()])
    with pytest.raises(ValueError, match="mixed protocol"):
        reconcile(
            [ORDER, replace(ORDER, symbol="INTC")],
            [_receipt(), _receipt(replace(ORDER, symbol="INTC"), strategy_protocol_hash="b" * 64)],
        )


@pytest.mark.parametrize(
    "bad",
    [
        {"matches_intent": False},
        {"matches_intent": None},
        {"cycle_state": "PENDING"},
        {"intentions": 2},
        {"side": "SELL"},
        {"shares": Decimal("51.1")},
        {"shares": Decimal(52)},
        {"filled": Decimal(49)},
        {"fill_count": 0},
        {"outcome": "CANCELED"},
        {"accepted_at": None},
        {"submitted_at": AT},
        {"first_fill": AT},
        {"cancel_at": AT},
        {"target": None},
        {"stop_price": Decimal(100_100_000)},
        {"entry_price": Decimal("100000000.5")},
        {"symbol": "TSLA"},
        {"levels": {}},
        {"plan_shares": Decimal(52)},
        {"has_intent": False},
    ],
)
def test_reject_inconsistent_evidence(bad: dict[str, Any]) -> None:
    with pytest.raises(ValueError):
        reconcile([ORDER], [_receipt(**bad)])


def test_unknown_protocol_rejected_before_database_access() -> None:
    with pytest.raises(ValueError, match="protocol"):
        export_orders([ORDER], "bayn.jev.protocol.v51")


@pytest.mark.parametrize("field", ["maximumEntryPriceMicros", "profitLimitPriceMicros", "sourceEndAt", "source"])
def test_reject_retained_plan_conflicts(field: str) -> None:
    row = _receipt()
    del row["levels"][field]
    with pytest.raises(ValueError, match="retained plan"):
        reconcile([ORDER], [row])


def test_future_source_or_other_proposal_at_same_cut_is_rejected() -> None:
    row = _receipt()
    row["levels"]["sourceEndAt"] = "2026-01-12T15:00:00.001Z"
    with pytest.raises(ValueError, match="retained plan"):
        reconcile([ORDER], [row])
    with pytest.raises(ValueError, match="retained plan"):
        reconcile([replace(ORDER, proposal_id="f" * 64)], [_receipt()])


def test_reject_unscoped_or_ambiguous_audit_before_entry_query(monkeypatch: pytest.MonkeyPatch) -> None:
    from unittest.mock import MagicMock

    import psycopg

    for scopes in ([], [{"account_id": "one"}, {"account_id": "two"}]):
        connect = MagicMock()
        db = connect.return_value.__enter__.return_value
        db.execute.return_value.fetchall.return_value = scopes
        monkeypatch.setattr(psycopg, "connect", connect)
        with pytest.raises(ValueError, match="single PAPER"):
            export_orders([ORDER], "bayn.jev.protocol.v50")
        assert all("autonomous_cycles" not in call.args[0] for call in db.execute.call_args_list)
