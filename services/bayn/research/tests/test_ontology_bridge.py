import json

import pytest

from bayn_research.experiments import ExperimentRecord, record_experiment
from bayn_research.experiments.ontology_bridge import (
    KnowledgeValidationError,
    build_knowledge_delta,
    build_research_context_digest,
)

SOURCE = "https://github.com/proompteng/lab/blob/" + "a" * 40 + "/docs/bayn/README.md#L2-L4"
ACRONYM = {"name": "TEST", "description": "Test glossary entry.", "sources": [SOURCE]}
RULE = {
    "key": "stock-neutral",
    "description": "Do not compare survivorship-filtered equities against an ETF leg.",
    "searchTerm": "execution_order_churn_daily",
    "sources": ["https://github.com/proompteng/lab/pull/12"],
}
ANALYSIS = {
    "name": "Bayn: Churn sample",
    "description": "Count eligible rows.",
    "sql": "SELECT count(order_count) FROM public.execution_order_churn_daily WHERE account_id = $1::text",
    "sources": [SOURCE],
    "referencedTables": ["public.execution_order_churn_daily"],
}


def _record(path, id_, hypothesis="Volatility-controlled cross-sectional signals.") -> None:
    record_experiment(
        ExperimentRecord(
            experiment_id=id_,
            date="2026-11-28",
            git_commit="a" * 40,
            compute_target="cpu",
            hypothesis=hypothesis,
            universe=("TEST",),
            dev_cpcv_pbo=0.3,
            dev_dsr=0.4,
            holdout_cost_surface={},
            corr_vs_b0=None,
            corr_vs_macro_v3=None,
            verdict="NO_PROMOTION",
            artifact_sha256="3" * 64,
            notes=json.dumps(
                {
                    "evidence_scope": "development",
                    "dev_metrics": {f"strategy_{i}_net_usd": -i for i in range(150)},
                    "failure_modes": ["Costs erased gross returns.", "Unstable across folds."],
                }
            ),
        ),
        ledger_path=path,
    )


def test_delta_reuses_source_commit_and_all_three_schema_kinds(tmp_path):
    ledger = tmp_path / "ledger.jsonl"
    _record(ledger, "ALPHA-14")
    delta = build_knowledge_delta(
        "ALPHA-14",
        "Verified report and data dictionary.",
        acronyms=[ACRONYM],
        rules=[RULE],
        analyses=[ANALYSIS],
        referenced_tables=ANALYSIS["referencedTables"],
        ledger_path=ledger,
    )
    assert delta["schemaVersion"] == "bayn.ontology.knowledge-delta.v1"
    assert delta["sourceCommit"] == "a" * 40
    assert delta["changes"] == [
        {"kind": "acronym", **ACRONYM},
        {"kind": "rule", **RULE},
        {"kind": "analysis", **ANALYSIS},
    ]


@pytest.mark.parametrize(
    "unsafe",
    [
        "sk-" + "z" * 12,
        "risk-adjusted\nsk-" + "z" * 8,
        "prefixsk-proj-" + "z" * 10,
        "prefix_sk-" + "z" * 8,
        "prefix2sk-" + "z" * 8,
        "prefixsk-ant-" + "z" * 12,
        "prefixsk-svcacct-" + "z" * 12,
        "prefixsk-" + "z" * 20,
        "prefixsk-" + "z" * 48,
        "ghp_" + "t" * 12,
        "auto_ontology_" + "o" * 12,
        "Use https://example.invalid",
        "name@example.invalid",
        "-----BEGIN RSA PRIVATE KEY-----",
    ],
)
def test_safe_text_refuses_credential_url_and_contact_shapes_without_echo(tmp_path, unsafe):
    ledger = tmp_path / "ledger.jsonl"
    _record(ledger, "ALPHA-14")
    with pytest.raises(KnowledgeValidationError) as error:
        build_knowledge_delta("ALPHA-14", unsafe, acronyms=[ACRONYM], ledger_path=ledger)
    assert unsafe not in str(error.value)
    with pytest.raises(KnowledgeValidationError):
        build_knowledge_delta(
            "ALPHA-14",
            "Verified.",
            acronyms=[{**ACRONYM, "description": unsafe}],
            ledger_path=ledger,
        )


def test_rejects_unpinned_paths_unlisted_tables_and_unexpected_fields(tmp_path):
    ledger = tmp_path / "ledger.jsonl"
    _record(ledger, "ALPHA-14")
    for invalid in (
        {**ACRONYM, "sources": ["https://github.com/proompteng/lab/blob/main/docs/bayn/README.md"]},
        {**ACRONYM, "sources": ["https://github.com/somewhere/else/pull/12"]},
        {**ACRONYM, "account_id": "private"},
    ):
        with pytest.raises(KnowledgeValidationError):
            build_knowledge_delta("ALPHA-14", "Verified.", acronyms=[invalid], ledger_path=ledger)
    with pytest.raises(KnowledgeValidationError, match="analysis relation"):
        build_knowledge_delta("ALPHA-14", "Verified.", analyses=[ANALYSIS], ledger_path=ledger)
    with pytest.raises(KnowledgeValidationError, match="exactly one"):
        build_knowledge_delta("unknown", "Verified.", acronyms=[ACRONYM], ledger_path=ledger)


def test_digest_uses_curated_context_without_sql_or_unbounded_history(tmp_path):
    ledger = tmp_path / "ledger.jsonl"
    knowledge = tmp_path / "knowledge.json"
    _record(ledger, "ALPHA-13")
    _record(ledger, "ALPHA-14")
    knowledge.write_text(
        json.dumps(
            {
                "schemaVersion": "bayn.ontology.knowledge.v1",
                "acronyms": [ACRONYM],
                "rules": [RULE],
                "analyses": [ANALYSIS],
            }
        )
    )
    digest = build_research_context_digest(ledger_path=ledger, knowledge_path=knowledge, limit=1)
    assert [row["experiment_id"] for row in digest["experiments"]] == ["ALPHA-14"]
    assert digest["experiments"][0]["verdict"] == "NO_PROMOTION"
    assert digest["experiments"][0]["evidence_scope"] == "development"
    assert digest["experiments"][0]["notes"] == "Costs erased gross returns."
    assert "strategy_0_net_usd" not in json.dumps(digest)
    assert digest["acronyms"] == [ACRONYM]
    assert digest["rules"] == [RULE]
    assert digest["analyses"] == [{key: value for key, value in ANALYSIS.items() if key != "sql"}]


def test_digest_keeps_ordinary_risk_language_and_checks_the_full_hypothesis(tmp_path):
    path = tmp_path / "ledger.jsonl"
    hypothesis = "Compare risk-adjusted returns after risk-reducing closes."
    _record(path, "ALPHA-14", hypothesis)
    assert build_research_context_digest(ledger_path=path)["experiments"][0]["hypothesis"] == hypothesis
    _record(path, "ALPHA-15", hypothesis + " sk-" + "x" * 8)
    with pytest.raises(KnowledgeValidationError, match="ledger hypothesis"):
        build_research_context_digest(ledger_path=path)


@pytest.mark.parametrize("note", ["See https://example.invalid", "x" * 1001, "sk-" + "x" * 16])
def test_digest_withholds_unsafe_optional_notes_without_losing_the_record(tmp_path, note):
    path = tmp_path / "ledger.jsonl"
    _record(path, "ALPHA-14")
    data = json.loads(path.read_text())
    data.update(holdout_cost_surface={"5bp": {"usd": -1}}, notes=note)
    path.write_text(json.dumps(data) + "\n")
    digest = build_research_context_digest(ledger_path=path)
    [entry] = digest["experiments"]
    assert entry["experiment_id"] == "ALPHA-14"
    assert entry["notes"] is None and entry["notes_withheld"] is True
    assert note not in json.dumps(digest)


def test_digest_validates_committed_catalog_and_ledger():
    result = build_research_context_digest()
    assert "ALPHA-5A" in {row["experiment_id"] for row in result["experiments"]}
    assert any(row["name"] == "Bayn: Daily execution fill slippage" for row in result["analyses"])
