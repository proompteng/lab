import subprocess
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]
GATEWAY = "agents-memory-mcp-gateway"
RUN_LABEL = "agents.proompteng.ai/run-uid"


class MemoryMcpRenderTest(unittest.TestCase):
    def test_production_gateway_and_runner_boundary(self):
        rendered = subprocess.check_output(
            [
                "kustomize",
                "build",
                "--enable-helm",
                str(ROOT / "argocd/applications/agents"),
            ],
            text=True,
        )
        docs = {
            (
                doc["kind"],
                doc["metadata"].get("namespace"),
                doc["metadata"]["name"],
            ): doc
            for doc in yaml.safe_load_all(rendered)
            if doc
        }
        self.assertFalse(any(kind == "Namespace" for kind, _, _ in docs))
        self.assertEqual(
            docs["ClusterRole", None, GATEWAY]["rules"],
            [
                {
                    "apiGroups": ["authentication.k8s.io"],
                    "resources": ["tokenreviews"],
                    "verbs": ["create"],
                }
            ],
        )
        deploy = docs["Deployment", "agents", GATEWAY]["spec"]["template"]["spec"]
        self.assertEqual(deploy["serviceAccountName"], GATEWAY)
        (container,) = deploy["containers"]
        self.assertEqual(
            container["command"], ["bun", "run", "src/memory-mcp/index.ts"]
        )
        env = {item["name"]: item for item in container["env"]}
        self.assertEqual(
            env["DATABASE_URL"]["valueFrom"]["secretKeyRef"],
            {"name": "agents-db-app", "key": "uri"},
        )
        self.assertEqual(env["OPENAI_EMBEDDING_DIMENSION"]["value"], "4096")
        self.assertEqual(
            env["OPENAI_EMBEDDING_MODEL"]["value"], "qwen3-embedding-saigak:8b"
        )
        self.assertEqual(
            env["AGENTS_MEMORY_MCP_NAMESPACES"]["value"], "agents,synthesis"
        )
        self.assertNotIn(("IngressRoute", "agents", GATEWAY), docs)
        self.assertNotIn(("NetworkPolicy", "agents", "agentrun-triage-egress"), docs)
        for namespace in ["agents", "synthesis"]:
            rules = docs["Role", namespace, GATEWAY]["rules"]
            self.assertEqual(
                {resource for rule in rules for resource in rule["resources"]},
                {"pods", "jobs", "agentruns", "agents"},
            )
            self.assertTrue(all(rule["verbs"] == ["get"] for rule in rules))
            self.assertEqual(
                docs["RoleBinding", namespace, GATEWAY]["subjects"],
                [{"kind": "ServiceAccount", "name": GATEWAY, "namespace": "agents"}],
            )
            policy = docs["NetworkPolicy", namespace, f"{GATEWAY}-runner-egress"][
                "spec"
            ]
            self.assertIn(
                {"key": RUN_LABEL, "operator": "Exists"},
                policy["podSelector"]["matchExpressions"],
            )
            expected_gateway = {
                "namespaceSelector": {
                    "matchLabels": {"kubernetes.io/metadata.name": "agents"}
                },
                "podSelector": {
                    "matchLabels": {
                        "app.kubernetes.io/name": GATEWAY,
                        "app.kubernetes.io/instance": "agents",
                    }
                },
            }
            self.assertIn(
                {
                    "to": [expected_gateway],
                    "ports": [{"port": 8080, "protocol": "TCP"}],
                },
                policy["egress"],
            )
            for rule in policy["egress"]:
                self.assertTrue(rule["to"])
                for peer in rule["to"]:
                    selector = peer.get("namespaceSelector", {})
                    for condition in selector.get("matchExpressions", []):
                        self.assertEqual(condition["operator"], "NotIn")
                        self.assertTrue(
                            {"agents", "traefik", "tailscale"}
                            <= set(condition["values"])
                        )
                    if selector.get("matchLabels") == {
                        "kubernetes.io/metadata.name": "agents"
                    }:
                        self.assertTrue(peer["podSelector"])
                        self.assertTrue(
                            {port["port"] for port in rule["ports"]}
                            <= {8080, 8091, 8092}
                        )
                        if (
                            peer["podSelector"]
                            .get("matchLabels", {})
                            .get("app.kubernetes.io/name")
                            == "agents-controllers"
                        ):
                            self.assertEqual(
                                rule["ports"], [{"port": 8091, "protocol": "TCP"}]
                            )


if __name__ == "__main__":
    unittest.main()
