from __future__ import annotations

import tomllib
from hashlib import sha256

from tests.live_config_manifest_contract.support import (
    Decimal,
    Mapping,
    _assert_chip_universe,
    _assert_exact_live_execution_chip_universe,
    _assert_exact_quote_covered_paper_strategy_universe,
    _assert_exact_shared_market_data_universes,
    _container_env,
    _csv_symbols,
    _csv_values,
    _load_job_container,
    _load_torghut_clickhouse_manifest,
    _load_torghut_strategy_catalog,
    _load_yaml_mapping,
    _manifest_bool,
    _params,
    _repo_root,
    _strategy_decimal,
    _TestLiveConfigManifestContractBase,
    cast,
    load_pod_container,
)


class TestMarketDataAndRecovery(_TestLiveConfigManifestContractBase):
    def test_strategy_catalog_universes_are_chip_only(self) -> None:
        for strategy in _load_torghut_strategy_catalog():
            raw_symbols = strategy.get("universe_symbols")
            self.assertIsInstance(
                raw_symbols,
                list,
                f"{strategy.get('name')} missing explicit universe_symbols",
            )
            _assert_chip_universe(
                self,
                cast(list[object], raw_symbols),
                context=f"strategy {strategy.get('name')}",
            )

    def test_enabled_paper_sleeves_are_chip_universe_with_safe_profiles(self) -> None:
        strategies = _load_torghut_strategy_catalog()
        enabled = {
            str(strategy.get("name")): strategy
            for strategy in strategies
            if _manifest_bool(strategy, "enabled")
        }
        self.assertEqual(
            set(enabled),
            {
                "microbar-volume-continuation-long-top2-chip-v1",
                "microbar-prev-day-open45-reversal-long-top1-chip-v1",
                "intraday-tsmom-profit-v3",
                "breakout-continuation-long-v1",
                "mean-reversion-rebound-long-v1",
                "mean-reversion-exhaustion-short-v1",
                "washout-rebound-long-v1",
                "late-day-continuation-long-v1",
                "microbar-cross-sectional-pairs-v1",
            },
        )

        for name, strategy in enabled.items():
            description = str(strategy.get("description") or "").lower()
            params = _params(strategy)
            raw_symbols = strategy.get("universe_symbols")

            self.assertIn("paper-only", description)
            self.assertIsInstance(raw_symbols, list)
            if name == "intraday-tsmom-profit-v3":
                self.assertIn("$500/day", description)
                _assert_exact_live_execution_chip_universe(
                    self,
                    cast(list[object], raw_symbols),
                    context=f"{name} universe",
                )
            elif name == "microbar-cross-sectional-pairs-v1":
                self.assertIn("h-pairs", description)
                _assert_exact_live_execution_chip_universe(
                    self,
                    cast(list[object], raw_symbols),
                    context=f"{name} source collection universe",
                )
            else:
                self.assertIn("$300/day", description)
                _assert_exact_quote_covered_paper_strategy_universe(
                    self,
                    cast(list[object], raw_symbols),
                    context=f"{name} universe",
                )
            self.assertNotIn("max_notional_per_trade", strategy)
            position_limit = _strategy_decimal(strategy, "max_position_pct_equity")
            self.assertIsNotNone(position_limit)
            self.assertLessEqual(position_limit or Decimal("0"), Decimal("0.5"))
            if str(strategy.get("strategy_type")) == "microbar_cross_sectional_long_v1":
                self.assertEqual(params.get("position_isolation_mode"), "per_strategy")
            elif (
                str(strategy.get("strategy_type"))
                == "microbar_cross_sectional_pairs_v1"
            ):
                self.assertEqual(name, "microbar-cross-sectional-pairs-v1")
                self.assertEqual(params.get("position_isolation_mode"), "per_strategy")
                self.assertEqual(params.get("max_gross_exposure_pct_equity"), "1.0")
                self.assertEqual(params.get("max_pair_legs"), "2")
                self.assertEqual(params.get("top_n"), "1")
                self.assertEqual(
                    params.get("min_cross_section_continuation_rank"), "0.55"
                )
                self.assertEqual(params.get("entry_minute_after_open"), "60")
                self.assertEqual(params.get("exit_minute_after_open"), "120")
                self.assertEqual(params.get("session_flatten_start_minute_utc"), "1170")
                self.assertEqual(params.get("long_stop_loss_bps"), "10")
                self.assertEqual(
                    params.get("long_trailing_stop_activation_profit_bps"), "8"
                )
                self.assertEqual(params.get("long_trailing_stop_drawdown_bps"), "4")
                self.assertEqual(params.get("max_hold_seconds"), "7200")
                self.assertEqual(params.get("max_session_negative_exit_bps"), "10")
                self.assertEqual(params.get("max_stop_loss_exits_per_session"), "1")
                self.assertEqual(params.get("stop_loss_lockout_seconds"), "1800")
            elif str(strategy.get("strategy_type")) == "intraday_tsmom_v1":
                self.assertEqual(name, "intraday-tsmom-profit-v3")
                self.assertEqual(params.get("max_spread_bps"), "20")
                self.assertEqual(params.get("long_stop_loss_bps"), "6")
                self.assertEqual(params.get("short_stop_loss_bps"), "6")
                self.assertEqual(params.get("entry_cooldown_seconds"), "1200")
                self.assertEqual(params.get("position_isolation_mode"), "per_strategy")
            elif str(strategy.get("strategy_type")) == "breakout_continuation_long_v1":
                self.assertEqual(name, "breakout-continuation-long-v1")
                self.assertEqual(params.get("max_spread_bps"), "20")
                self.assertEqual(params.get("position_isolation_mode"), "per_strategy")
            elif str(strategy.get("strategy_type")) in {
                "mean_reversion_rebound_long_v1",
                "mean_reversion_exhaustion_short_v1",
            }:
                self.assertIn(
                    name,
                    {
                        "mean-reversion-rebound-long-v1",
                        "mean-reversion-exhaustion-short-v1",
                    },
                )
                self.assertEqual(params.get("position_isolation_mode"), "per_strategy")
                self.assertLessEqual(
                    Decimal(str(params.get("max_spread_bps") or "0")),
                    Decimal("20"),
                )
            elif str(strategy.get("strategy_type")) == "washout_rebound_long_v1":
                self.assertEqual(name, "washout-rebound-long-v1")
                self.assertEqual(params.get("position_isolation_mode"), "per_strategy")
                self.assertLessEqual(
                    Decimal(str(params.get("max_spread_bps") or "0")),
                    Decimal("20"),
                )
            elif str(strategy.get("strategy_type")) == "late_day_continuation_long_v1":
                self.assertEqual(name, "late-day-continuation-long-v1")
                self.assertEqual(params.get("position_isolation_mode"), "per_strategy")
                self.assertLessEqual(
                    Decimal(str(params.get("max_spread_bps") or "0")),
                    Decimal("22"),
                )
            else:
                self.fail(
                    f"enabled paper strategy {name} has unexpected type {strategy.get('strategy_type')}"
                )

    def test_runtime_symbol_sources_preserve_trading_and_observation_universes(
        self,
    ) -> None:
        ws_config = _load_yaml_mapping("argocd/applications/torghut/ws/configmap.yaml")
        ws_container = load_pod_container(
            "argocd/applications/torghut/ws/deployment.yaml"
        )
        universe_config = _load_yaml_mapping(
            "argocd/applications/torghut/clickhouse/bayn-universe-v2-configmap.yaml"
        )
        ws_data = ws_config.get("data")
        self.assertIsInstance(ws_data, Mapping)
        ws_metadata = ws_config.get("metadata")
        self.assertIsInstance(ws_metadata, Mapping)
        ws_annotations = cast(Mapping[str, object], ws_metadata).get("annotations")
        self.assertIsInstance(ws_annotations, Mapping)
        universe_data = universe_config.get("data")
        self.assertIsInstance(universe_data, Mapping)

        env_entries = cast(list[Mapping[str, object]], ws_container.get("env", []))
        env_by_name = {
            str(entry.get("name")): entry
            for entry in env_entries
            if isinstance(entry.get("name"), str)
        }

        _assert_exact_shared_market_data_universes(
            self, cast(Mapping[str, object], ws_data)
        )
        observation_symbols = _csv_symbols(
            cast(Mapping[str, object], universe_data).get("UNIVERSE_SYMBOLS")
        )
        self.assertEqual(observation_symbols, ["DBC", "EFA", "IEF", "SPY", "VNQ"])
        self.assertEqual(observation_symbols, sorted(observation_symbols))
        self.assertEqual(
            cast(Mapping[str, object], universe_data).get("UNIVERSE_ID"),
            "cross-asset-taa-v1",
        )
        self.assertEqual(
            cast(Mapping[str, object], universe_data).get("UNIVERSE_SYMBOL_HASH"),
            sha256(",".join(observation_symbols).encode()).hexdigest(),
        )

        expected_universe_refs = {
            "ALPACA_OBSERVATION_SYMBOLS": "UNIVERSE_SYMBOLS",
            "MARKET_DATA_UNIVERSE_ID": "UNIVERSE_ID",
            "MARKET_DATA_UNIVERSE_SYMBOL_HASH": "UNIVERSE_SYMBOL_HASH",
        }
        for env_name, key in expected_universe_refs.items():
            env_entry = cast(Mapping[str, object], env_by_name.get(env_name, {}))
            value_from = cast(Mapping[str, object], env_entry.get("valueFrom", {}))
            config_map_ref = cast(
                Mapping[str, object], value_from.get("configMapKeyRef", {})
            )
            self.assertEqual(
                config_map_ref,
                {"name": "bayn-universe-v2", "key": key},
                f"{env_name} must come from the authoritative Bayn universe ConfigMap",
            )

        self.assertNotIn("SYMBOLS", env_by_name)
        self.assertNotIn("SYMBOLS_ALLOWLIST", env_by_name)
        self.assertNotIn("JANGAR_SYMBOLS_URL", ws_data)
        self.assertEqual(
            cast(Mapping[str, object], ws_annotations).get(
                "argocd.argoproj.io/sync-options"
            ),
            "Replace=true",
        )

    def test_shared_market_data_contract_rejects_subscription_and_coverage_drift(
        self,
    ) -> None:
        config = _load_yaml_mapping("argocd/applications/torghut/ws/configmap.yaml")
        data = cast(Mapping[str, object], config["data"])
        invalid_configs = (
            (
                {
                    "ALPACA_MARKET_DATA_BARS_SYMBOLS": str(data["SYMBOLS"]).replace(
                        "TSLA,", ""
                    )
                },
                "twenty-two-symbol",
            ),
            (
                {
                    "ALPACA_MARKET_DATA_QUOTES_SYMBOLS": "AAPL,AMZN,GOOGL,IWM,META,MSFT,NVDA,QQQ"
                },
                "WebSocket quotes",
            ),
            (
                {"ALPACA_LATEST_BAR_SYMBOLS": "GOOGL"},
                "completed REST bars must not overlap",
            ),
            (
                {"ALPACA_LATEST_SYMBOLS": "SPY"},
                "must not be combined with ALPACA_LATEST_SYMBOLS",
            ),
            (
                {
                    "ALPACA_LATEST_QUOTE_SYMBOLS": str(
                        data["ALPACA_LATEST_QUOTE_SYMBOLS"]
                    ).replace("TSLA,", "")
                },
                "remaining quotes symbols",
            ),
            (
                {
                    "ALPACA_LATEST_TRADE_SYMBOLS": str(
                        data["ALPACA_LATEST_TRADE_SYMBOLS"]
                    ).replace("TSLA,", "")
                },
                "remaining trades symbols",
            ),
            (
                {"ALPACA_MARKET_DATA_TRADES_SYMBOLS": "AAPL,NVDA"},
                "WebSocket trades",
            ),
            (
                {
                    "SYMBOLS": f"{data['SYMBOLS']},UNREQUESTED",
                    "SYMBOLS_ALLOWLIST": f"{data['SYMBOLS_ALLOWLIST']},UNREQUESTED",
                },
                "shared source symbols must exactly match",
            ),
            (
                {"ALPACA_MARKET_DATA_CHANNELS": "trades,quotes,bars,updatedBars"},
                "only the reviewed WS channels",
            ),
        )
        for overrides, message in invalid_configs:
            with (
                self.subTest(overrides=overrides),
                self.assertRaisesRegex(AssertionError, message),
            ):
                _assert_exact_shared_market_data_universes(self, {**data, **overrides})

    def test_autonomy_config_does_not_treat_normal_no_signal_as_critical(self) -> None:
        manifest = _load_yaml_mapping(
            "argocd/applications/torghut/autonomy-configmap.yaml"
        )
        data = manifest.get("data")
        self.assertIsInstance(data, Mapping)

        critical_reasons = _csv_values(
            cast(Mapping[str, object], data).get(
                "TRADING_SIGNAL_STALENESS_ALERT_CRITICAL_REASONS"
            )
        )
        self.assertEqual(
            critical_reasons,
            {"cursor_ahead_of_stream", "universe_source_unavailable"},
        )

    def test_clickhouse_replicas_are_not_pinned_to_single_architecture(self) -> None:
        manifest = _load_torghut_clickhouse_manifest()
        pod_templates = (
            manifest.get("spec", {}).get("templates", {}).get("podTemplates", [])
        )
        self.assertTrue(pod_templates)
        for template in pod_templates:
            self.assertIsInstance(template, Mapping)
            spec = cast(Mapping[str, object], template).get("spec")
            self.assertIsInstance(spec, Mapping)
            node_selector = cast(Mapping[str, object], spec).get("nodeSelector")
            self.assertNotEqual(
                node_selector,
                {"kubernetes.io/arch": "arm64"},
                f"{template.get('name')} pins ClickHouse to one architecture",
            )

    def test_torghut_declares_tigerbeetle_cluster(self) -> None:
        manifest = _load_yaml_mapping(
            "argocd/applications/torghut/tigerbeetle-cluster.yaml"
        )
        pyproject = tomllib.loads(
            (_repo_root() / "services/torghut/pyproject.toml").read_text()
        )
        client_pin = next(
            dependency.split("==", maxsplit=1)[1]
            for dependency in pyproject["project"]["dependencies"]
            if dependency.startswith("tigerbeetle==")
        )

        self.assertEqual(manifest["apiVersion"], "tigerbeetle.proompteng.ai/v1alpha1")
        self.assertEqual(manifest["kind"], "TigerBeetleCluster")
        self.assertEqual(
            manifest["metadata"],
            {
                "name": "torghut-tigerbeetle",
                "namespace": "torghut",
                "labels": {
                    "app.kubernetes.io/name": "torghut-tigerbeetle",
                    "app.kubernetes.io/part-of": "torghut",
                },
            },
        )
        spec = manifest["spec"]
        self.assertIsInstance(spec, Mapping)
        spec_mapping = cast(Mapping[str, object], spec)
        self.assertEqual(spec_mapping["clusterID"], "2001")
        self.assertEqual(spec_mapping["replicas"], 1)
        self.assertEqual(
            spec_mapping["image"],
            {
                "repository": "ghcr.io/tigerbeetle/tigerbeetle",
                "tag": client_pin,
                "pullPolicy": "IfNotPresent",
            },
        )
        self.assertEqual(client_pin, "0.17.9")
        self.assertEqual(
            spec_mapping["storage"], {"className": "rook-ceph-block", "size": "100Gi"}
        )
        self.assertEqual(spec_mapping["nodeSelector"], {"kubernetes.io/arch": "arm64"})
        self.assertEqual(spec_mapping["pdb"], {"enabled": True, "minAvailable": 1})
        self.assertEqual(spec_mapping["health"], {"checkIntervalSeconds": 5})

    def test_torghut_kustomization_excludes_retired_tigerbeetle_cluster(self) -> None:
        manifest = _load_yaml_mapping("argocd/applications/torghut/kustomization.yaml")
        resources = manifest.get("resources")

        self.assertIsInstance(resources, list)
        self.assertNotIn("tigerbeetle-cluster.yaml", resources)
        self.assertNotIn("tigerbeetle-smoke-job.yaml", resources)
        self.assertNotIn("tigerbeetle-journal-order-events-cronjob.yaml", resources)
        self.assertNotIn(
            "bounded-paper-route-target-materialization-cronjob.yaml", resources
        )
        self.assertNotIn(
            "whitepaper-autoresearch-replay-materialization-cronworkflow.yaml",
            resources,
        )

    def test_whitepaper_autoresearch_replay_materialization_cronworkflow_is_removed(
        self,
    ) -> None:
        self.assertFalse(
            (
                _repo_root() / "argocd/applications/torghut/"
                "whitepaper-autoresearch-replay-materialization-cronworkflow.yaml"
            ).exists()
        )

    def test_tigerbeetle_recovery_smoke_allows_io_uring(self) -> None:
        _, smoke_container = _load_job_container(
            "argocd/applications/torghut/tigerbeetle-smoke-job.yaml"
        )
        smoke_security_context = cast(
            Mapping[str, object],
            smoke_container.get("securityContext", {}),
        )
        smoke_seccomp_profile = cast(
            Mapping[str, object],
            smoke_security_context.get("seccompProfile", {}),
        )
        self.assertEqual(smoke_seccomp_profile.get("type"), "Unconfined")

    def test_torghut_tigerbeetle_smoke_job_runs_protocol_proof(self) -> None:
        spec, container = _load_job_container(
            "argocd/applications/torghut/tigerbeetle-smoke-job.yaml"
        )
        env = _container_env(container)

        self.assertEqual(spec.get("backoffLimit"), 3)
        self.assertEqual(spec.get("activeDeadlineSeconds"), 300)
        self.assertRegex(
            container.get("image", ""),
            r"^registry\.ide-newton\.ts\.net/lab/torghut@sha256:[0-9a-f]{64}$",
        )
        self.assertEqual(
            container.get("command"),
            ["/bin/bash", "-lc"],
        )
        args = container.get("args")
        self.assertIsInstance(args, list)
        self.assertIn("scripts/verify_tigerbeetle_ledger.py --mode smoke", str(args[0]))
        self.assertEqual(env.get("TORGHUT_TIGERBEETLE_ENABLED"), "true")
        self.assertEqual(env.get("TORGHUT_TIGERBEETLE_REQUIRED"), "true")
        self.assertEqual(env.get("TORGHUT_TIGERBEETLE_CLUSTER_ID"), "2001")
        self.assertEqual(
            env.get("TORGHUT_TIGERBEETLE_REPLICA_ADDRESSES"),
            "torghut-tigerbeetle.torghut.svc.cluster.local:3000",
        )
        self.assertEqual(env.get("TORGHUT_TIGERBEETLE_RPC_TIMEOUT_SECONDS"), "30")
