import json
import subprocess
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]
GATEWAY = "agents-memory-mcp-gateway"
RUN_LABEL = "agents.proompteng.ai/run-uid"
RESEARCH_WRITER_URL = "BAYN_RESEARCH_WRITER_DATABASE_URL"
MEMORY_NAMESPACES = ["agents", "synthesis", "agents-ultra"]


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
        self.assertNotIn(RESEARCH_WRITER_URL, env)
        self.assertEqual(
            env["DATABASE_URL"]["valueFrom"]["secretKeyRef"],
            {"name": "agents-db-app", "key": "uri"},
        )
        self.assertEqual(env["OPENAI_EMBEDDING_DIMENSION"]["value"], "4096")
        self.assertEqual(
            env["OPENAI_EMBEDDING_MODEL"]["value"], "qwen3-embedding-saigak:8b"
        )
        self.assertEqual(
            env["AGENTS_MEMORY_MCP_NAMESPACES"]["value"].split(","), MEMORY_NAMESPACES
        )
        controller = docs["Deployment", "agents", "agents-controllers"]
        (controller_container,) = controller["spec"]["template"]["spec"]["containers"]
        controller_env = {item["name"]: item for item in controller_container["env"]}
        namespaces = controller_env["AGENTS_CONTROLLER_NAMESPACES"]["value"].split(",")
        self.assertIn("agents-ultra", namespaces)
        self.assertEqual(
            controller_env["AGENTS_MEMORY_MCP_NAMESPACES"]["value"].split(","),
            MEMORY_NAMESPACES,
        )
        self.assertNotIn(("IngressRoute", "agents", GATEWAY), docs)
        self.assertNotIn(("NetworkPolicy", "agents", "agentrun-triage-egress"), docs)

        shared_values = yaml.safe_load((ROOT / "argocd/applications/agents/values.yaml").read_text())
        smoke = shared_values["argocdHooks"]["smoke"]["agentRun"]
        self.assertEqual(smoke["spec"]["runtime"]["config"]["serviceAccountName"], "argo-workflows-workflow")
        self.assertEqual(
            {
                name for (kind, namespace, name), job in docs.items()
                if kind == "Job" and namespace == "agents"
                and job["spec"]["template"]["spec"].get("serviceAccountName") == "agents-sa"
            },
            {"agents-smoke-run", "agents-smoke-cleanup"},
        )

        for gateway in ("agents-colab-mcp-gateway", "agents-auto-ontology-mcp-gateway"):
            container = docs["Deployment", "agents", gateway]["spec"]["template"][
                "spec"
            ]["containers"][0]
            binding_env = next(
                item["value"]
                for item in container["env"]
                if item["name"] == "AGENTS_MCP_ADDITIONAL_RUNNER_BINDINGS"
            )
            self.assertEqual(
                json.loads(binding_env),
                {namespace: {"agy-ultra": "agy-ultra"} for namespace in ("agents", "agents-ultra")},
            )
            self.assertIn(
                "agy-ultra",
                next(
                    rule["resourceNames"]
                    for rule in docs["Role", "agents", gateway]["rules"]
                    if rule["resources"] == ["agentproviders"]
                ),
            )
            rules = docs["Role", "agents-ultra", gateway]["rules"]
            self.assertTrue(all(rule["verbs"] == ["get"] for rule in rules))
            self.assertEqual(
                next(
                    rule["resourceNames"]
                    for rule in rules
                    if rule["resources"] == ["agentproviders"]
                ),
                ["agy-ultra"],
            )
            self.assertEqual(
                docs["RoleBinding", "agents-ultra", gateway]["subjects"],
                [{"kind": "ServiceAccount", "name": gateway, "namespace": "agents"}],
            )
            ingress = docs["NetworkPolicy", "agents", gateway]["spec"]["ingress"]
            self.assertIn(
                {
                    "namespaceSelector": {
                        "matchLabels": {"kubernetes.io/metadata.name": "agents-ultra"}
                    },
                    "podSelector": {
                        "matchExpressions": [
                            {
                                "key": "agents.proompteng.ai/provider",
                                "operator": "In",
                                "values": ["agy-ultra"],
                            }
                        ]
                    },
                },
                ingress[0]["from"],
            )

        for namespace in MEMORY_NAMESPACES:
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

    def test_hosted_embedding_credentials_projected_without_unrelated_secrets(self):
        rendered = subprocess.check_output(
            [
                "helm",
                "template",
                "agents",
                str(ROOT / "charts/agents"),
                "--namespace",
                "agents",
                "--set",
                "memoryMcpGateway.enabled=true",
                "--set",
                "env.vars.OPENAI_API_BASE_URL=https://api.openai.com/v1",
                "--set",
                "env.secrets[0].name=OPENAI_API_KEY",
                "--set",
                "env.secrets[0].secretName=openai-embeddings",
                "--set",
                "env.secrets[0].key=api-key",
                "--set",
                "env.secrets[1].name=GITHUB_TOKEN",
                "--set",
                "env.secrets[1].secretName=github-token",
                "--set",
                "env.secrets[1].key=token",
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
        (container,) = docs["Deployment", "agents", GATEWAY]["spec"]["template"][
            "spec"
        ]["containers"]
        env = {item["name"]: item for item in container["env"]}
        self.assertEqual(
            env["OPENAI_API_KEY"]["valueFrom"]["secretKeyRef"],
            {"name": "openai-embeddings", "key": "api-key"},
        )
        self.assertEqual(
            env["OPENAI_API_BASE_URL"]["value"],
            "https://api.openai.com/v1",
        )
        self.assertNotIn("GITHUB_TOKEN", env)

    def test_research_writer_secret_reference_is_gateway_only(self):
        rendered = subprocess.check_output(
            [
                "helm",
                "template",
                "agents",
                str(ROOT / "charts/agents"),
                "--namespace",
                "agents",
                "--set",
                "memoryMcpGateway.enabled=true",
                "--set",
                "memoryMcpGateway.researchWriterSecretRef.name=research-writer",
                "--set",
                "memoryMcpGateway.researchWriterSecretRef.key=uri",
            ],
            text=True,
        )
        matching = [
            (doc["metadata"]["name"], container["name"], env)
            for doc in yaml.safe_load_all(rendered)
            if doc and doc["kind"] in ("Deployment", "StatefulSet", "Job")
            for container in doc["spec"]["template"]["spec"]["containers"]
            for env in container.get("env", [])
            if env["name"] == RESEARCH_WRITER_URL
        ]
        self.assertEqual(
            matching,
            [
                (
                    GATEWAY,
                    "gateway",
                    {
                        "name": RESEARCH_WRITER_URL,
                        "valueFrom": {
                            "secretKeyRef": {"name": "research-writer", "key": "uri"},
                        },
                    },
                )
            ],
        )


if __name__ == "__main__":
    unittest.main()
