from __future__ import annotations

from decimal import Decimal

from yaml import safe_load

from app.trading.economic_policy import load_economic_policy
from tests.live_config_manifest_contract.support import _repo_root


def test_replay_policy_limits_gross_exposure_and_participation() -> None:
    policy = load_economic_policy()
    assert policy.sizing.max_gross_exposure_pct_equity == Decimal("1.0")
    assert policy.sizing.max_participation_rate == Decimal("0.10")


def test_replay_has_no_test_mock_or_stage_specific_quote_overrides() -> None:
    root = _repo_root()
    replay_loop = (
        root / "services/torghut/scripts/intraday_tsmom_replay/replay_loop.py"
    ).read_text(encoding="utf-8")
    cli_args = (
        root / "services/torghut/scripts/intraday_tsmom_replay/cli_args.py"
    ).read_text(encoding="utf-8")
    assert "unittest.mock" not in replay_loop
    assert "patch.object" not in replay_loop
    assert "--max-executable-spread-bps" not in cli_args
    assert "--max-quote-mid-jump-bps" not in cli_args


def test_enabled_strategy_envelopes_cannot_exceed_the_economic_policy() -> None:
    policy = load_economic_policy()
    configmap = safe_load(
        (
            _repo_root() / "argocd/applications/torghut/strategy-configmap.yaml"
        ).read_text(encoding="utf-8")
    )
    strategy_document = safe_load(configmap["data"]["strategies.yaml"])
    for strategy in strategy_document["strategies"]:
        if strategy.get("enabled") is not True:
            continue
        configured_gross = strategy.get("params", {}).get(
            "max_gross_exposure_pct_equity"
        )
        if configured_gross is None:
            continue
        assert Decimal(str(configured_gross)) <= (
            policy.sizing.max_gross_exposure_pct_equity
        ), strategy["name"]
