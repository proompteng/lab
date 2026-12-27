from __future__ import annotations

from pathlib import Path
from typing import Mapping, cast
from unittest import TestCase

from yaml import safe_load, safe_load_all


def _repo_root() -> Path:
    for parent in Path(__file__).resolve().parents:
        if (parent / "argocd").is_dir() and (parent / "services" / "torghut").is_dir():
            return parent
    raise AssertionError("repository root not found")


def _load(relative_path: str) -> dict[str, object]:
    payload = safe_load((_repo_root() / relative_path).read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise AssertionError(f"{relative_path} did not parse to a mapping")
    return cast(dict[str, object], payload)


class RetiredRuntimeTests(TestCase):
    def test_retired_execution_manifests_are_absent(self) -> None:
        root = _repo_root() / "argocd/applications/torghut"
        for path in (
            "knative-service.yaml",
            "knative-service-sim.yaml",
            "scheduler-deployment.yaml",
            "scheduler-service.yaml",
            "ta-sim",
            "db-migrations-job.yaml",
            "historical-simulation-workflowtemplate.yaml",
            "broker-economic-ledger-reconciliation-cronjob.yaml",
            "order-lineage-reconciliation-cronjob.yaml",
            "generated-resource-retention-cronjob.yaml",
            "analysis-template-runtime-ready.yaml",
            "analysis-template-activity.yaml",
            "analysis-template-teardown-clean.yaml",
            "analysis-template-artifact-bundle.yaml",
            "llm-guardrails-exporter.yaml",
            "llm-guardrails-exporter-configmap.yaml",
            "whitepapers-bucket-bootstrap-job.yaml",
        ):
            self.assertFalse((root / path).exists(), path)

    def test_retired_runtimes_are_excluded_from_gitops(self) -> None:
        kustomization = _load("argocd/applications/torghut/kustomization.yaml")
        resources = set(cast(list[str], kustomization["resources"]))
        self.assertTrue(
            {
                "scheduler-deployment.yaml",
                "scheduler-service.yaml",
                "knative-service.yaml",
                "knative-service-sim.yaml",
                "ta-sim",
                "postgres-cluster.yaml",
                "tigerbeetle-cluster.yaml",
                "llm-guardrails-exporter.yaml",
            }.isdisjoint(resources)
        )
        self.assertTrue(
            {"ws", "ta", "market-data-archive", "clickhouse", "notebooks"}.issubset(
                resources
            )
        )
        self.assertFalse(
            any("revision-prune" in resource for resource in resources),
            "revision cleanup is a guarded one-time operation, not a persistent Job",
        )

        manifest_root = _repo_root() / "argocd/applications/torghut"
        for resource_path in manifest_root.rglob("*.yaml"):
            if "charts" in resource_path.relative_to(manifest_root).parts:
                continue
            for document in safe_load_all(resource_path.read_text(encoding="utf-8")):
                if not isinstance(document, dict):
                    continue
                manifest = cast(dict[str, object], document)
                kind = str(manifest.get("kind") or "")
                serialized = str(manifest).lower()
                if kind in {"Job", "CronJob"}:
                    self.assertNotIn("revisions.serving.knative.dev", serialized)
                    self.assertNotIn("delete revision", serialized)
                    self.assertNotIn("delete revisions", serialized)
                if kind not in {"Role", "ClusterRole"}:
                    continue
                rules = cast(list[Mapping[str, object]], manifest.get("rules", []))
                for rule in rules:
                    api_groups = cast(list[str], rule.get("apiGroups", []))
                    rule_resources = cast(list[str], rule.get("resources", []))
                    verbs = cast(list[str], rule.get("verbs", []))
                    grants_revision_delete = (
                        "serving.knative.dev" in api_groups
                        and bool({"revisions", "revisions/*"} & set(rule_resources))
                        and bool({"delete", "deletecollection", "*"} & set(verbs))
                    )
                    self.assertFalse(
                        grants_revision_delete,
                        "revision cleanup must not have persistent delete RBAC",
                    )

    def test_runtime_image_requires_scheduler_entrypoint(self) -> None:
        dockerfile = (_repo_root() / "services/torghut/Dockerfile").read_text(
            encoding="utf-8"
        )
        self.assertEqual(dockerfile.count("test -f /app/app/scheduler_main.py"), 2)
