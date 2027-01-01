"""Reconcile selected Jev entries with submitted PAPER brackets for quote calibration.

Run against the read-only Bayn audit standby using libpq's PG* variables. Provide
the full selected cohort for each date and one protocol. The output is a research
witness to stored orders, with no broker credentials, order IDs or account IDs.
This checks relational evidence. It does not certify a decision or authorize trading.

    python -m bayn_research.jev.submission_export --protocol bayn.jev.protocol.v50 \
        --selected "$DIR/selected.json" --selected-sha256 "$DIGEST" --output "$DIR/submitted.json"
"""

from __future__ import annotations

import argparse
import json
from collections.abc import Iterable, Mapping, Sequence
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

import psycopg
from psycopg.rows import dict_row

from bayn_research.jev.quote_entry_calibration import SelectedDecision, load_selected_decisions, parse_iso_utc_ns
from bayn_research.jev.study_io import write_verified

# Read one row per funded plan. A protective reduction may share the same
# cycle and symbol. Keep the ordered entry plus stray brackets for validation.
_QUERY = """
WITH cuts AS MATERIALIZED (
  SELECT c.cycle_id, c.account_id, c.execution_session_date::text AS session, c.state AS cycle_state,
    c.strategy_protocol_hash, doc."strategyDecision"->>'decidedAt' AS decided,
    doc."strategyDecision"#>'{exitPolicy,plans}' AS plans,
    doc."targetPlan"->>'status' AS disposition,
    doc."targetPlan"->>'reason' AS reason, doc."orderedIntentIds" AS ids
  FROM autonomous_cycles c
  JOIN autonomous_cycle_shadow_decisions d USING (cycle_id, decision_hash)
  CROSS JOIN LATERAL jsonb_to_record(public.audit_cycle_decision_document(d.cycle_id, d.decision_hash))
    doc("strategyDecision" jsonb, "targetPlan" jsonb, "orderedIntentIds" jsonb)
  WHERE c.account_id=%(account)s AND c.execution_session_date = ANY(%(dates)s)
    AND c.execution_calendar_source='alpaca-v2-calendar' AND c.entry_attempt_ordinal IS NOT NULL
    AND doc."strategyDecision"#>>'{evidence,observation,protocol,schemaVersion}' = %(protocol)s
    AND doc."strategyDecision"#>'{exitPolicy,plans}' <> '{}'::jsonb
)
SELECT c.session,c.decided,p.symbol,c.cycle_state,c.strategy_protocol_hash,c.disposition,c.reason,
  (p.plan->>'maximumQuantityAtoms')::numeric / 1e9 AS plan_shares, p.plan->'levels' AS levels,
  jsonb_array_length(c.ids) AS intentions, i.intent_id IS NOT NULL AS has_intent,
  i.state AS intent_state, i.terminal_outcome AS outcome, i.created_at AS intent_at,
  start.occurred_at AS submitted_at, ack.occurred_at AS accepted_at, cancel.occurred_at AS cancel_at,
  (start.request_body->>'qty')::numeric AS shares, i.side,
  (start.request_body->>'limit_price')::numeric * 1000000 AS entry_price,
  (start.request_body#>>'{stop_loss,stop_price}')::numeric * 1000000 AS stop_price,
  (start.request_body#>>'{stop_loss,limit_price}')::numeric * 1000000 AS stop_limit,
  (start.request_body#>>'{take_profit,limit_price}')::numeric * 1000000 AS target,
  (c.ids = jsonb_build_array(i.intent_id)
    AND start.request_body->>'order_class'='bracket' AND start.request_body->>'type'='limit'
    AND start.request_body->>'client_order_id'=i.client_order_id
    AND start.request_body->>'symbol'=i.symbol AND upper(start.request_body->>'side')=i.side
    AND (start.request_body->>'qty')::numeric * 1e9=i.quantity_atoms
    AND (start.request_body->>'limit_price')::numeric * 1e6=i.limit_price_micros
    AND i.protection->>'_tag'=CASE i.side WHEN 'BUY' THEN 'Bracket' ELSE 'EquityShortBracket' END
  ) AS matches_intent,
  fills.fill_count,coalesce(fills.atoms,0)/1e9 AS filled,fills.first_fill
FROM cuts c
CROSS JOIN LATERAL jsonb_each(c.plans) p(symbol,plan)
LEFT JOIN intents i ON i.account_id=c.account_id AND i.cycle_id=c.cycle_id AND i.symbol=p.symbol
  AND (c.ids ? i.intent_id OR i.protection->>'_tag' IN ('Bracket', 'EquityShortBracket'))
LEFT JOIN mutation_events start ON start.intent_id=i.intent_id AND start.event_type='SUBMIT_STARTED'
LEFT JOIN mutation_events ack ON ack.intent_id=i.intent_id AND ack.mutation_id=start.mutation_id
  AND ack.event_type='SUBMIT_ACCEPTED'
LEFT JOIN mutation_events cancel ON cancel.intent_id=i.intent_id AND cancel.event_type='CANCEL_STARTED'
LEFT JOIN LATERAL (
  SELECT count(*) AS fill_count,sum(f.quantity_atoms) AS atoms,min(f.source_timestamp::timestamptz) AS first_fill
  FROM fills f WHERE f.account_id=i.account_id AND f.intent_id=i.intent_id AND f.side=i.side
) fills ON true
ORDER BY c.session,c.decided,p.symbol
"""

_SCOPE = """
SELECT DISTINCT account_id FROM authority_generations
WHERE broker_environment='sandbox' AND maximum='PAPER'
  AND current_user='bayn_audit_ro' AND pg_is_in_recovery()
"""


def _whole(value: Decimal | None, name: str, minimum: int = 1) -> int:
    if value is None or not value.is_finite() or value != int(value) or value < minimum:
        raise ValueError(f"Invalid {name} in submitted bracket")
    return int(value)


def _clock(value: datetime) -> str:
    if value is None or value.tzinfo is None:
        raise ValueError("Missing or naive order clock")
    # Match the stored PostgreSQL JSON timestamps without rounding microseconds.
    stamp = value.astimezone(UTC).isoformat(timespec="microseconds").removesuffix("+00:00")
    return stamp.rstrip("0").rstrip(".") + "+00:00"


def reconcile(selected: Sequence[SelectedDecision], rows: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Account for every selection, including planner blocks with no order."""
    remaining = {s.key: s for s in selected}
    if not remaining or len(remaining) != len(selected):
        raise ValueError("Expected a unique, nonempty selection cohort")
    orders = []
    hashes = set()
    for row in rows:
        key = row["symbol"], parse_iso_utc_ns(row["decided"])
        sel = remaining.pop(key, None)
        if sel is None or sel.session != row["session"]:
            raise ValueError("Duplicate, unexpected or misdated entry plan")
        levels = row["levels"]
        entry_field = "maximumEntryPriceMicros" if sel.side == "LONG" else "minimumEntryPriceMicros"
        if (
            not isinstance(levels, dict)
            or row["plan_shares"] != sel.shares
            or levels.get("symbol") != sel.symbol
            or levels.get(entry_field) != str(sel.limit_micros)
            or levels.get("stopPriceMicros") != str(sel.stop_micros)
            or levels.get("stopLimitPriceMicros") != str(sel.stop_limit_micros)
            or levels.get("profitLimitPriceMicros") != str(sel.target_micros)
            or not isinstance(levels.get("source"), dict)
            or levels["source"].get("setup") != sel.setup
            or not isinstance(levels.get("sourceEndAt"), str)
            or (sel.proposal_id is not None and levels.get("proposalId") != sel.proposal_id)
            or parse_iso_utc_ns(levels["sourceEndAt"]) > sel.decided_ns
        ):
            raise ValueError(f"Selection differs from retained plan for {sel.symbol} at {sel.decided}")
        hashes.add(row["strategy_protocol_hash"])
        if row["disposition"] == "BLOCKED":
            if row["cycle_state"] != "BLOCKED" or not row["reason"] or row["intentions"] != 0 or row["has_intent"]:
                raise ValueError("Inconsistent blocked plan")
            continue
        if (
            row["cycle_state"] != "COMPLETED"
            or row["disposition"] != "PLANNED"
            or not row["has_intent"]
            or row["intent_state"] != "TERMINAL"
            or row["intentions"] != 1
            or not row["matches_intent"]
            or row["side"] != ("BUY" if sel.side == "LONG" else "SELL")
        ):
            raise ValueError("Unsettled or mismatched entry intent")
        shares = _whole(row["shares"], "quantity")
        filled = _whole(row["filled"], "filled quantity", 0)
        fills = row["fill_count"]
        outcome = row["outcome"]
        if (
            shares > sel.shares
            or filled > shares
            or (fills > 0) != (filled > 0)
            or outcome not in ("FILLED", "CANCELED")
            or (outcome == "FILLED") != (filled == shares)
        ):
            raise ValueError("Inconsistent submitted or filled quantity")
        intent, submitted, accepted = (_clock(row[k]) for k in ("intent_at", "submitted_at", "accepted_at"))
        if not sel.decided_ns <= parse_iso_utc_ns(intent) <= parse_iso_utc_ns(submitted) <= parse_iso_utc_ns(accepted):
            raise ValueError("Entry clocks out of order")
        if filled and (not row["first_fill"] or row["first_fill"] < row["submitted_at"]):
            raise ValueError("Missing or premature fill")
        cancel = row["cancel_at"]
        if cancel is not None and cancel < row["submitted_at"]:
            raise ValueError("Premature cancellation")
        limit, stop, collar, target = (_whole(row[k], k) for k in ("entry_price", "stop_price", "stop_limit", "target"))
        if not (collar <= stop < limit < target if sel.side == "LONG" else target < limit < stop <= collar):
            raise ValueError("Invalid submitted bracket prices")
        orders.append(
            {
                "symbol": sel.symbol,
                "session": sel.session,
                "decided": sel.decided,
                "intentAt": intent,
                "submittedAt": submitted,
                "acceptedAt": accepted,
                "cancelStartedAt": _clock(cancel) if cancel is not None else None,
                "outcome": outcome,
                "side": sel.side,
                "shares": shares,
                "filledShares": filled,
                "fillCount": fills,
                "limitMicros": limit,
                "stopMicros": stop,
                "stopLimitMicros": collar,
                "targetMicros": target,
            }
        )
    if remaining or None in hashes or len(hashes) != 1:
        raise ValueError("Missing plans or mixed protocol identities")
    return orders


def export_orders(selected: Sequence[SelectedDecision], protocol: str) -> list[dict[str, Any]]:
    if protocol not in ("bayn.jev.protocol.v49", "bayn.jev.protocol.v50"):
        raise ValueError("Unsupported protocol")
    dates = sorted({date.fromisoformat(s.session) for s in selected})
    with psycopg.connect(connect_timeout=10, row_factory=dict_row) as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        db.execute("SET LOCAL statement_timeout='90s'")
        scope = db.execute(_SCOPE).fetchall()
        if len(scope) != 1:
            raise ValueError("Expected a single PAPER account on the Bayn audit standby")
        params = {"account": scope[0]["account_id"], "dates": dates, "protocol": protocol}
        return reconcile(selected, db.execute(_QUERY, params))


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--selected", type=Path, required=True)
    parser.add_argument("--selected-sha256", required=True)
    parser.add_argument("--protocol", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    selected, digest = load_selected_decisions(args.selected, args.selected_sha256)
    orders = export_orders(selected, args.protocol)
    payload = (json.dumps(orders, separators=(",", ":")) + "\n").encode()
    checksum = write_verified(args.output, payload, inputs=[args.selected])
    print(
        json.dumps(
            {
                "protocol": args.protocol,
                "selectedSha256": digest,
                "submittedSha256": checksum,
                "selected": len(selected),
                "submitted": len(orders),
                "blocked": len(selected) - len(orders),
            }
        )
    )


if __name__ == "__main__":
    main()
