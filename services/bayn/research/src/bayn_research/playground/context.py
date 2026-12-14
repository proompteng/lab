"""Compact context from the audit database and private research archive."""

from __future__ import annotations

import os

import psycopg

from bayn_research.experiments.ledger import DEFAULT_LEDGER_PATH, ExperimentRecord, load_ledger
from bayn_research.experiments.ontology_bridge import build_research_context_digest
from bayn_research.experiments.store import load_experiments
from bayn_research.playground.store import CONNECT_OPTIONS

PROMOTION_GATES = {
    "sharpe_5bp_min": 1.10,
    "sharpe_10bp_min": 1.00,
    "abs_rho_b0_lt": 0.20,
    "abs_rho_macro_v3_lt": 0.20,
}
FALSIFIED_FAMILIES = [f"ALPHA-{i}" for i in range(6, 17)]
BASELINE_REFERENCE = "ALPHA-9 registered 5 bp baseline (historical replay, not live trading readback)"


def _read_audit(url: str) -> list[ExperimentRecord]:
    with psycopg.connect(url, **CONNECT_OPTIONS) as conn:
        conn.read_only = True
        return load_experiments(connection=conn)


def context(limit: int = 8) -> dict:
    if not 1 <= limit <= 25:
        raise ValueError("context limit must be between 1 and 25")
    if not DEFAULT_LEDGER_PATH.is_file():
        raise ValueError("Materialize the private Bayn experiment archive before reading research context")
    fallback = build_research_context_digest(ledger_path=DEFAULT_LEDGER_PATH, limit=1)
    fallback_rows = {row.experiment_id: row.to_dict() for row in load_ledger(DEFAULT_LEDGER_PATH)}
    catalog = fallback_rows.copy()
    db = os.environ.get("BAYN_AUDIT_DATABASE_URL")
    source, database_status = "ledger + ontology", "not configured"
    if db:
        try:
            rows = _read_audit(db)
            if not rows:
                raise ValueError("empty audit database")
            catalog.update({row.experiment_id: row.to_dict() for row in rows})
            source, database_status = "public.research_experiments + ledger + ontology", "read-only query succeeded"
        except (psycopg.Error, ValueError):
            # libpq errors can contain connection details; never print the DSN.
            database_status = "unavailable or incompatible; using archived evidence"

    def brief(row: dict) -> dict:
        return {key: row.get(key) for key in ("experiment_id", "verdict", "hypothesis", "artifact_sha256")}

    baselines = fallback_rows["ALPHA-9"]["holdout_cost_surface"]["5bp"]
    return {
        "source": source,
        "database_status": database_status,
        "reference_baselines_5bp": {
            "50/50 B0 + Macro V3": baselines["baseline_50mv3_50b0_sharpe"],
            "100% Macro V3 + 50% B0": baselines["baseline_100mv3_50b0_sharpe"],
        },
        "baseline_evidence": BASELINE_REFERENCE,
        "sleeve_3_gates": PROMOTION_GATES,
        # A new DB receipt must not erase a falsified historical family.
        "falsified_families": [brief(fallback_rows[id_]) for id_ in FALSIFIED_FAMILIES],
        "recent_experiments": [
            brief(row)
            for row in sorted(catalog.values(), key=lambda row: str(row.get("date", "")), reverse=True)[:limit]
        ],
        "ontology_rules": [row["key"] for row in fallback["rules"]],
    }


def markdown(brief: dict) -> str:
    baselines = [f"- {name}: {value:+.3f} Sharpe" for name, value in brief["reference_baselines_5bp"].items()]
    gates = brief["sleeve_3_gates"]
    failed = [f"- {row['experiment_id']}: {row['hypothesis']}" for row in brief["falsified_families"]]
    recent = [
        f"- {row['experiment_id']} ({row['verdict']}): {row['hypothesis']}" for row in brief["recent_experiments"]
    ]
    return "\n".join(
        [
            "# Bayn research context",
            "",
            f"{brief['source']} ({brief['database_status']})",
            "",
            "## Reference baselines at 5 bp",
            *baselines,
            "",
            brief["baseline_evidence"],
            "",
            "## Sleeve #3 gates",
            f"- SR@5bp >= {gates['sharpe_5bp_min']:.2f}; SR@10bp >= {gates['sharpe_10bp_min']:.2f}",
            f"- |rho_B0| < {gates['abs_rho_b0_lt']:.2f}; |rho_MacroV3| < {gates['abs_rho_macro_v3_lt']:.2f}",
            "",
            "## Falsified families",
            *failed,
            "",
            "## Recent experiments",
            *recent,
            "",
            "## Ontology rules",
            *(f"- {rule}" for rule in brief["ontology_rules"]),
        ]
    )
