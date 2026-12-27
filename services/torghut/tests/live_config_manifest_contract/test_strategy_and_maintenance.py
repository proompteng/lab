from __future__ import annotations

from tests.live_config_manifest_contract.support import (
    Decimal,
    Mapping,
    _assert_exact_live_execution_chip_universe,
    _load_torghut_feature_flags,
    _load_yaml_mapping,
    _repo_root,
    _TestLiveConfigManifestContractBase,
    cast,
    json,
    safe_load,
)


class TestTorghutScheduledMaintenance(_TestLiveConfigManifestContractBase):
    def test_tigerbeetle_journal_order_events_cronjob_is_removed(self) -> None:
        relative_path = (
            "argocd/applications/torghut/tigerbeetle-journal-order-events-cronjob.yaml"
        )
        self.assertFalse((_repo_root() / relative_path).exists())
        kustomization = _load_yaml_mapping(
            "argocd/applications/torghut/kustomization.yaml"
        )
        resources = kustomization.get("resources")
        self.assertIsInstance(resources, list)
        self.assertNotIn("tigerbeetle-journal-order-events-cronjob.yaml", resources)
        self.assertTrue(
            (
                _repo_root()
                / "services/torghut/scripts/run_tigerbeetle_journal_cron.py"
            ).is_file(),
            "retain the bounded runner for explicit operator-driven repair",
        )

    def test_empirical_promotion_renewal_cronjob_is_removed_from_gitops(
        self,
    ) -> None:
        relative_path = (
            "argocd/applications/torghut/empirical-promotion-renewal-cronjob.yaml"
        )
        self.assertFalse((_repo_root() / relative_path).exists())
        kustomization = _load_yaml_mapping(
            "argocd/applications/torghut/kustomization.yaml"
        )
        resources = kustomization.get("resources")
        self.assertIsInstance(resources, list)
        self.assertNotIn("empirical-promotion-renewal-cronjob.yaml", resources)

    def test_profitability_sweep_universes_are_chip_only(self) -> None:
        trading_config_dir = (
            _repo_root() / "services" / "torghut" / "config" / "trading"
        )
        checked_universe_sets = 0
        for path in sorted(trading_config_dir.glob("profitability-frontier*.yaml")):
            payload = safe_load(path.read_text(encoding="utf-8"))
            self.assertIsInstance(payload, dict, f"{path} did not parse to a mapping")
            overrides = cast(Mapping[str, object], payload).get("strategy_overrides")
            if not isinstance(overrides, Mapping):
                continue
            raw_universe_sets = overrides.get("universe_symbols")
            if raw_universe_sets is None:
                continue
            self.assertIsInstance(
                raw_universe_sets,
                list,
                f"{path} missing strategy_overrides.universe_symbols",
            )
            for index, raw_symbols in enumerate(cast(list[object], raw_universe_sets)):
                self.assertIsInstance(
                    raw_symbols,
                    list,
                    f"{path} universe_symbols[{index}] is not a list",
                )
                _assert_exact_live_execution_chip_universe(
                    self,
                    cast(list[object], raw_symbols),
                    context=f"{path.name} universe_symbols[{index}]",
                )
                checked_universe_sets += 1
        self.assertGreater(checked_universe_sets, 0)

    def test_washout_profitability_frontier_requires_capital_safe_replay(
        self,
    ) -> None:
        payload = _load_yaml_mapping(
            "services/torghut/config/trading/profitability-frontier-consistent-washout.yaml"
        )
        consistency_constraints = payload.get("consistency_constraints")
        self.assertIsInstance(consistency_constraints, Mapping)
        constraints = cast(Mapping[str, object], consistency_constraints)

        self.assertIs(payload.get("disable_other_strategies"), True)
        self.assertLessEqual(
            Decimal(str(constraints.get("max_gross_exposure_pct_equity"))),
            Decimal("1.0"),
        )
        self.assertGreaterEqual(
            Decimal(str(constraints.get("min_cash"))),
            Decimal("0"),
        )

    def test_candidate_records_are_not_left_on_mixed_large_cap_universes(self) -> None:
        candidates_dir = (
            _repo_root() / "services" / "torghut" / "config" / "trading" / "candidates"
        )
        for path in sorted(candidates_dir.glob("*.json")):
            payload = json.loads(path.read_text(encoding="utf-8"))
            self.assertIsInstance(payload, dict, f"{path} did not parse to a mapping")
            candidate_strategy = payload.get("candidate_strategy")
            self.assertIsInstance(
                candidate_strategy,
                Mapping,
                f"{path} missing candidate_strategy",
            )
            raw_symbols = cast(Mapping[str, object], candidate_strategy).get(
                "universe_symbols"
            )
            self.assertIsInstance(
                raw_symbols,
                list,
                f"{path} missing candidate_strategy.universe_symbols",
            )
            _assert_exact_live_execution_chip_universe(
                self,
                cast(list[object], raw_symbols),
                context=f"{path.name} candidate universe",
            )

    def test_feature_flags_defaults_keep_execution_advisor_disabled(self) -> None:
        flags = _load_torghut_feature_flags()

        def _require_flag_enabled_false(key: str) -> None:
            raw_flag = flags.get(key)
            self.assertIsInstance(raw_flag, dict)
            self.assertIn("enabled", raw_flag)
            self.assertIs(raw_flag.get("enabled"), False)

        _require_flag_enabled_false("torghut_trading_execution_advisor_enabled")
        _require_flag_enabled_false(
            "torghut_trading_execution_advisor_live_apply_enabled"
        )
        _require_flag_enabled_false(
            "torghut_trading_db_schema_graph_allow_divergence_roots"
        )
        _require_flag_enabled_false("torghut_llm_fail_open_live_approved")
        _require_flag_enabled_false("torghut_llm_shadow_mode")
