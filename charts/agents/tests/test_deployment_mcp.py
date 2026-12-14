import json
import subprocess
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]
CHART = ROOT / "charts" / "agents"
GATEWAY = "agents-deployment-mcp-gateway"


def render_chart(values: dict | None = None, *extra_args: str) -> list[dict]:
    cmd = ["helm", "template", "agents", str(CHART), "--namespace", "agents", *extra_args]
    stdin_text = None
    if values is not None:
        cmd.extend(["-f", "-"])
        stdin_text = json.dumps(values)
    result = subprocess.run(cmd, input=stdin_text, text=True, capture_output=True, check=False)
    if result.returncode != 0:
        raise AssertionError(result.stderr)
    return [doc for doc in yaml.safe_load_all(result.stdout) if doc]


class DeploymentMcpChartTest(unittest.TestCase):
    def test_disabled_by_default_renders_zero_resources_and_zero_controller_env(self):
        docs = render_chart()
        deployment_mcp_docs = [
            doc
            for doc in docs
            if GATEWAY in doc.get("metadata", {}).get("name", "")
        ]
        self.assertEqual(deployment_mcp_docs, [])

        for doc in docs:
            if doc.get("kind") != "Deployment":
                continue
            for container in doc["spec"]["template"]["spec"]["containers"]:
                env_names = {entry["name"] for entry in container.get("env", [])}
                self.assertNotIn("AGENTS_DEPLOYMENT_MCP_URL", env_names)
                self.assertNotIn("AGENTS_DEPLOYMENT_MCP_NAMESPACES", env_names)

        prod_docs = render_chart(None, "--values", str(ROOT / "argocd/applications/agents/values.yaml"))
        prod_deployment_mcp_docs = [
            doc
            for doc in prod_docs
            if GATEWAY in doc.get("metadata", {}).get("name", "")
        ]
        self.assertEqual(prod_deployment_mcp_docs, [])

    def test_enabled_read_only_mode_enforces_hardening_and_zero_mutation_rbac(self):
        docs = render_chart(
            {
                "controllers": {"enabled": True},
                "deploymentMcpGateway": {
                    "enabled": True,
                    "enableMutations": False,
                    "namespaces": ["agents"],
                    "policy": {
                        "environment": "production",
                        "repository": "proompteng/lab",
                        "enableMutations": False,
                        "applications": [
                            {
                                "name": "saigak",
                                "argoNamespace": "argocd",
                                "targetNamespace": "saigak",
                                "repository": "proompteng/lab",
                                "sourcePath": "argocd/applications/saigak",
                                "expectedTargetRevision": "main",
                                "allowManualSync": True,
                                "allowKargoRetry": False,
                            },
                            {
                                "name": "agents",
                                "argoNamespace": "argocd",
                                "targetNamespace": "agents",
                                "repository": "proompteng/lab",
                                "sourcePath": "argocd/applications/agents",
                                "expectedTargetRevision": "kargo/agents",
                                "allowManualSync": False,
                                "allowKargoRetry": True,
                                "kargoStage": {
                                    "namespace": "agents-release",
                                    "name": "agents",
                                    "expectedBranch": "kargo/agents",
                                },
                            },
                        ],
                    },
                },
            }
        )
        by_key = {
            (doc["kind"], doc["metadata"].get("namespace"), doc["metadata"]["name"]): doc
            for doc in docs
        }

        deployment = by_key[("Deployment", "agents", GATEWAY)]
        pod_spec = deployment["spec"]["template"]["spec"]
        self.assertTrue(pod_spec["securityContext"]["runAsNonRoot"])
        self.assertEqual(pod_spec["securityContext"]["runAsUser"], 1000)
        self.assertFalse(pod_spec["enableServiceLinks"])
        container = pod_spec["containers"][0]
        self.assertTrue(container["securityContext"]["readOnlyRootFilesystem"])
        self.assertFalse(container["securityContext"]["allowPrivilegeEscalation"])
        self.assertEqual(container["securityContext"]["capabilities"]["drop"], ["ALL"])
        self.assertEqual(container["command"], ["bun", "run", "src/deployment-mcp/index.ts"])

        # ClusterRole is strictly TokenReview-only
        cluster_role = by_key[("ClusterRole", None, f"{GATEWAY}-tokenreview")]
        self.assertEqual(
            cluster_role["rules"],
            [{"apiGroups": ["authentication.k8s.io"], "resources": ["tokenreviews"], "verbs": ["create"]}],
        )

        # Zero secret reads or mutation verbs in read-only mode
        for (kind, ns, name), doc in by_key.items():
            if kind != "Role" or not name.startswith(GATEWAY):
                continue
            for rule in doc["rules"]:
                self.assertNotIn("secrets", rule["resources"], f"Role {ns}/{name} must never read secrets")
                self.assertNotIn("*", rule["resources"])
                self.assertNotIn("*", rule["verbs"])
                self.assertEqual(
                    set(rule["verbs"]) & {"create", "update", "patch", "delete"},
                    set(),
                    f"Read-only mode granted write verbs in Role {ns}/{name}: {rule}",
                )

        # Strict NetworkPolicy restricts ingress to runner pods with run-uid label
        netpol = by_key[("NetworkPolicy", "agents", GATEWAY)]
        self.assertEqual(netpol["spec"]["policyTypes"], ["Ingress"])
        self.assertEqual(
            netpol["spec"]["ingress"][0]["from"][0]["podSelector"]["matchExpressions"],
            [{"key": "agents.proompteng.ai/run-uid", "operator": "Exists"}],
        )

    def test_enabled_mutation_mode_scopes_rbac_and_blocks_gateway_secrets_from_runners(self):
        docs = render_chart(
            {
                "controllers": {"enabled": True},
                "deploymentMcpGateway": {
                    "enabled": True,
                    "enableMutations": True,
                    "namespaces": ["agents"],
                    "githubTokenSecretRef": {"name": "deployment-mcp-github", "key": "token"},
                    "argocdApiUrl": "http://argocd-server.argocd.svc.cluster.local:80",
                    "argocdTokenSecretRef": {"name": "deployment-mcp-argocd", "key": "token"},
                    "policy": {
                        "environment": "production",
                        "repository": "proompteng/lab",
                        "enableMutations": True,
                        "applications": [
                            {
                                "name": "saigak",
                                "argoNamespace": "argocd",
                                "targetNamespace": "saigak",
                                "repository": "proompteng/lab",
                                "sourcePath": "argocd/applications/saigak",
                                "expectedTargetRevision": "main",
                                "allowManualSync": True,
                                "allowKargoRetry": False,
                            },
                            {
                                "name": "agents",
                                "argoNamespace": "argocd",
                                "targetNamespace": "agents",
                                "repository": "proompteng/lab",
                                "sourcePath": "argocd/applications/agents",
                                "expectedTargetRevision": "kargo/agents",
                                "allowManualSync": False,
                                "allowKargoRetry": True,
                                "kargoStage": {
                                    "namespace": "agents-release",
                                    "name": "agents",
                                    "expectedBranch": "kargo/agents",
                                },
                            },
                        ],
                    },
                },
            }
        )
        by_key = {
            (doc["kind"], doc["metadata"].get("namespace"), doc["metadata"]["name"]): doc
            for doc in docs
        }

        argo_role = by_key[("Role", "argocd", f"{GATEWAY}-argo")]
        patch_rules = [rule for rule in argo_role["rules"] if "patch" in rule["verbs"]]
        self.assertEqual(len(patch_rules), 1)
        self.assertEqual(patch_rules[0]["resourceNames"], ["saigak"])

        kargo_role = by_key[("Role", "agents-release", f"{GATEWAY}-kargo")]
        create_rules = [rule for rule in kargo_role["rules"] if "create" in rule["verbs"]]
        self.assertEqual(create_rules, [{"apiGroups": ["kargo.akuity.io"], "resources": ["promotions"], "verbs": ["create"]}])

        # Controller env projects gateway URL and blocks both gateway secrets from runner AgentRuns
        controller = by_key[("Deployment", "agents", "agents-controllers")]
        ctrl_env = {entry["name"]: entry.get("value") for entry in controller["spec"]["template"]["spec"]["containers"][0]["env"]}
        self.assertEqual(ctrl_env["AGENTS_DEPLOYMENT_MCP_URL"], f"http://{GATEWAY}.agents.svc.cluster.local:8080/mcp")
        self.assertEqual(ctrl_env["AGENTS_DEPLOYMENT_MCP_NAMESPACES"], "agents")
        blocked = json.loads(ctrl_env["AGENTS_CONTROLLER_BLOCKED_SECRETS"])
        self.assertIn("deployment-mcp-github", blocked)
        self.assertIn("deployment-mcp-argocd", blocked)

    def test_wildcard_namespace_fails_closed(self):
        result = subprocess.run(
            [
                "helm",
                "template",
                "agents",
                str(CHART),
                "--namespace",
                "agents",
                "--set",
                "deploymentMcpGateway.enabled=true",
                "--set",
                "rbac.clusterScoped=true",
                "--set",
                "controller.namespaces={*}",
            ],
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Deployment MCP requires explicit namespaces", result.stderr)


if __name__ == "__main__":
    unittest.main()
