import json
import subprocess
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]
GATEWAY = "agents-memory-mcp-gateway"
RUN_LABEL = "agents.proompteng.ai/run-uid"
RESEARCH_WRITER_URL = "BAYN_RESEARCH_WRITER_DATABASE_URL"
RESEARCH_WRITER_CA = "BAYN_RESEARCH_WRITER_SSLROOTCERT"
RESEARCH_WRITER_SECRET = "bayn-research-writer-db"
RESEARCH_WRITER_CA_MOUNT = "/var/run/secrets/bayn-research-writer"
RESEARCH_WRITER_CA_PATH = f"{RESEARCH_WRITER_CA_MOUNT}/ca.crt"
MEMORY_NAMESPACES = ["agents", "synthesis"]
NS_LABEL = "kubernetes.io/metadata.name"


def _matches_selector(labels, selector):
    if selector is None:
        return True
    for key, value in (selector.get("matchLabels") or {}).items():
        if labels.get(key) != value:
            return False
    for expr in selector.get("matchExpressions") or []:
        key = expr["key"]
        op = expr["operator"]
        values = set(expr.get("values") or [])
        if op == "In":
            if labels.get(key) not in values:
                return False
        elif op == "NotIn":
            if key in labels and labels[key] in values:
                return False
        elif op == "Exists":
            if key not in labels:
                return False
        elif op == "DoesNotExist":
            if key in labels:
                return False
        else:
            raise AssertionError(f"Unsupported selector operator: {op}")
    return True


def _matches_peer(policy_ns, peer, target_ns, target_labels):
    if "ipBlock" in peer:
        return False
    ns_sel = peer.get("namespaceSelector")
    pod_sel = peer.get("podSelector")
    if ns_sel is None and pod_sel is None:
        return False
    if ns_sel is not None:
        if not _matches_selector({NS_LABEL: target_ns}, ns_sel):
            return False
    elif target_ns != policy_ns:
        return False
    if pod_sel is not None and not _matches_selector(target_labels, pod_sel):
        return False
    return True


def _matches_ports(rule_ports, port, protocol):
    if not rule_ports:
        return True
    return any(
        entry.get("port") == port and entry.get("protocol", "TCP") == protocol
        for entry in rule_ports
    )


def _direction_allowed(policies, direction, subject_ns, subject_labels, peer_ns, peer_labels, port, protocol):
    policy_type = "Egress" if direction == "egress" else "Ingress"
    peer_field = "to" if direction == "egress" else "from"
    selecting = [
        policy
        for policy in policies
        if policy["metadata"].get("namespace") == subject_ns
        and policy_type in (policy["spec"].get("policyTypes") or [])
        and _matches_selector(subject_labels, policy["spec"].get("podSelector"))
    ]
    if not selecting:
        return True
    for policy in selecting:
        for rule in policy["spec"].get(direction) or []:
            if not _matches_ports(rule.get("ports"), port, protocol):
                continue
            peers = rule.get(peer_field)
            if peers is None:
                return True
            if any(_matches_peer(subject_ns, peer, peer_ns, peer_labels) for peer in peers):
                return True
    return False


def _connection_allowed(policies, src_ns, src_labels, dst_ns, dst_labels, port, protocol="TCP"):
    return _direction_allowed(
        policies, "egress", src_ns, src_labels, dst_ns, dst_labels, port, protocol
    ) and _direction_allowed(
        policies, "ingress", dst_ns, dst_labels, src_ns, src_labels, port, protocol
    )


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
        sealed_writer = docs["SealedSecret", "agents", RESEARCH_WRITER_SECRET]
        self.assertEqual(
            sealed_writer["metadata"]["annotations"],
            {
                "argocd.argoproj.io/sync-wave": "-6",
                "argocd.proompteng.ai/wait-for-sealed-secret": "true",
            },
        )
        self.assertEqual(sealed_writer["spec"]["template"]["type"], "Opaque")
        self.assertEqual(
            sealed_writer["spec"]["template"]["metadata"],
            {"name": RESEARCH_WRITER_SECRET, "namespace": "agents"},
        )
        self.assertEqual(
            sorted(sealed_writer["spec"]["encryptedData"].keys()),
            ["ca.crt", "fqdn-uri"],
        )
        self.assertNotIn("data", sealed_writer["spec"]["template"])
        self.assertNotIn("stringData", sealed_writer["spec"]["template"])
        self.assertEqual(
            env[RESEARCH_WRITER_URL]["valueFrom"]["secretKeyRef"],
            {"name": RESEARCH_WRITER_SECRET, "key": "fqdn-uri"},
        )
        self.assertEqual(env[RESEARCH_WRITER_CA]["value"], RESEARCH_WRITER_CA_PATH)
        self.assertNotIn("PGSSLROOTCERT", env)
        self.assertEqual(
            container.get("volumeMounts"),
            [
                {"name": "atuin", "mountPath": "/var/lib/atuin"},
                {
                    "name": "atuin-account",
                    "mountPath": "/var/run/secrets/atuin-account",
                    "readOnly": True,
                },
                {
                    "name": "bayn-research-writer-ca",
                    "mountPath": RESEARCH_WRITER_CA_MOUNT,
                    "readOnly": True,
                }
            ],
        )
        self.assertEqual(
            deploy.get("volumes"),
            [
                {"name": "atuin", "emptyDir": {"sizeLimit": "1Gi"}},
                {
                    "name": "atuin-account",
                    "secret": {"secretName": "atuin-shared", "defaultMode": 288},
                },
                {
                    "name": "bayn-research-writer-ca",
                    "secret": {
                        "secretName": RESEARCH_WRITER_SECRET,
                        "defaultMode": 292,
                        "items": [{"key": "ca.crt", "path": "ca.crt"}],
                    },
                }
            ],
        )
        writer_url_consumers = [
            (doc["metadata"]["name"], item_container["name"])
            for doc in docs.values()
            if doc["kind"] in ("Deployment", "StatefulSet", "Job", "CronJob")
            for item_container in (
                doc["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"]
                if doc["kind"] == "CronJob"
                else doc["spec"]["template"]["spec"]["containers"]
            )
            if any(
                e["name"] in (RESEARCH_WRITER_URL, RESEARCH_WRITER_CA)
                for e in item_container.get("env", [])
            )
        ]
        self.assertEqual(writer_url_consumers, [(GATEWAY, "gateway")])
        secret_consumers = {RESEARCH_WRITER_SECRET: [], "atuin-shared": []}
        for doc in docs.values():
            if doc["kind"] not in ("Deployment", "StatefulSet", "Job", "CronJob", "DaemonSet"):
                continue
            workload = doc["spec"]["jobTemplate"] if doc["kind"] == "CronJob" else doc
            pod = workload["spec"]["template"]["spec"]
            for volume in pod.get("volumes", []):
                name = volume.get("secret", {}).get("secretName")
                if name in secret_consumers:
                    secret_consumers[name].append(doc["metadata"]["name"])
        self.assertEqual(secret_consumers[RESEARCH_WRITER_SECRET], [GATEWAY])
        self.assertEqual(secret_consumers["atuin-shared"], [GATEWAY])
        self.assertEqual(env["AGENTS_ATUIN_URL"]["value"], "http://atuin.atuin.svc.cluster.local:8888")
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
        self.assertIn(
            RESEARCH_WRITER_SECRET,
            json.loads(controller_env["AGENTS_CONTROLLER_BLOCKED_SECRETS"]["value"]),
        )
        self.assertIn("atuin-shared", json.loads(controller_env["AGENTS_CONTROLLER_BLOCKED_SECRETS"]["value"]))
        self.assertEqual(controller_env["AGENTS_ATUIN_ENABLED"]["value"], "true")
        gateway_policy = docs["NetworkPolicy", "agents", GATEWAY]["spec"]
        self.assertIn(
            {
                "to": [
                    {
                        "namespaceSelector": {"matchLabels": {NS_LABEL: "bayn"}},
                        "podSelector": {
                            "matchLabels": {
                                "cnpg.io/cluster": "bayn-db",
                                "cnpg.io/instanceRole": "primary",
                            }
                        },
                    }
                ],
                "ports": [{"port": 5432, "protocol": "TCP"}],
            },
            gateway_policy["egress"],
        )
        namespaces = controller_env["AGENTS_CONTROLLER_NAMESPACES"]["value"].split(",")
        self.assertEqual(namespaces, MEMORY_NAMESPACES)
        self.assertFalse(any(namespace == "agents-ultra" for _, namespace, _ in docs))
        self.assertEqual(
            controller_env["AGENTS_MEMORY_MCP_NAMESPACES"]["value"].split(","),
            MEMORY_NAMESPACES,
        )
        self.assertNotIn(("IngressRoute", "agents", GATEWAY), docs)
        self.assertEqual(env["AGENTS_ATUIN_RELAY"]["value"], "enabled")
        history = docs["Service", "agents", "agents-command-history"]["spec"]
        self.assertEqual(
            history["ports"],
            [{"name": "history-relay", "port": 8081, "targetPort": "history-relay"}],
        )
        self.assertIn({"containerPort": 8081, "name": "history-relay"}, container["ports"])
        routes = docs["IngressRoute", "agents", "agents-api"]["spec"]["routes"]
        (route,) = [
            r for r in routes if any(s["name"] == "agents-command-history" for s in r["services"])
        ]
        self.assertEqual(
            route["match"],
            "Host(`agents.k8s.proompteng.ai`) && Path(`/mcp/relay/history`) && Method(`POST`)",
        )
        self.assertEqual(route["services"], [{"name": "agents-command-history", "port": 8081}])
        self.assertFalse(any(s["name"] == GATEWAY for r in routes for s in r["services"]))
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
                {"agents": {"agy-ultra": "agy-ultra"}},
            )
            self.assertIn(
                "agy-ultra",
                next(
                    rule["resourceNames"]
                    for rule in docs["Role", "agents", gateway]["rules"]
                    if rule["resources"] == ["agentproviders"]
                ),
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
        default_rendered = subprocess.check_output(
            [
                "helm",
                "template",
                "agents",
                str(ROOT / "charts/agents"),
                "--namespace",
                "agents",
                "--set",
                "memoryMcpGateway.enabled=true",
            ],
            text=True,
        )
        default_docs = [doc for doc in yaml.safe_load_all(default_rendered) if doc]
        default_gateway = next(
            doc
            for doc in default_docs
            if doc["kind"] == "Deployment" and doc["metadata"]["name"] == GATEWAY
        )
        default_env = {
            e["name"]
            for e in default_gateway["spec"]["template"]["spec"]["containers"][0]["env"]
        }
        self.assertNotIn(RESEARCH_WRITER_URL, default_env)
        self.assertNotIn(RESEARCH_WRITER_CA, default_env)
        self.assertNotIn("volumes", default_gateway["spec"]["template"]["spec"])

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
                "controllers.enabled=true",
                "--set",
                "memoryMcpGateway.researchWriterSecretRef.name=research-writer",
                "--set",
                "memoryMcpGateway.researchWriterSecretRef.key=fqdn-uri",
            ],
            text=True,
        )
        rendered_docs = [doc for doc in yaml.safe_load_all(rendered) if doc]
        matching = [
            (doc["metadata"]["name"], container["name"], env)
            for doc in rendered_docs
            if doc["kind"] in ("Deployment", "StatefulSet", "Job")
            for container in doc["spec"]["template"]["spec"]["containers"]
            for env in container.get("env", [])
            if env["name"] in (RESEARCH_WRITER_URL, RESEARCH_WRITER_CA)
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
                            "secretKeyRef": {
                                "name": "research-writer",
                                "key": "fqdn-uri",
                            },
                        },
                    },
                ),
                (
                    GATEWAY,
                    "gateway",
                    {
                        "name": RESEARCH_WRITER_CA,
                        "value": RESEARCH_WRITER_CA_PATH,
                    },
                ),
            ],
        )
        rendered_gateway = next(
            doc
            for doc in rendered_docs
            if doc["kind"] == "Deployment" and doc["metadata"]["name"] == GATEWAY
        )
        self.assertEqual(
            rendered_gateway["spec"]["template"]["spec"]["containers"][0].get("volumeMounts"),
            [
                {
                    "name": "bayn-research-writer-ca",
                    "mountPath": RESEARCH_WRITER_CA_MOUNT,
                    "readOnly": True,
                }
            ],
        )
        self.assertEqual(
            rendered_gateway["spec"]["template"]["spec"].get("volumes"),
            [
                {
                    "name": "bayn-research-writer-ca",
                    "secret": {
                        "secretName": "research-writer",
                        "defaultMode": 292,
                        "items": [{"key": "ca.crt", "path": "ca.crt"}],
                    },
                }
            ],
        )
        for deploy_name in ("agents", "agents-controllers"):
            deploy = next(
                doc
                for doc in rendered_docs
                if doc["kind"] == "Deployment"
                and doc["metadata"]["name"] == deploy_name
            )
            env = {
                e["name"]: e["value"]
                for e in deploy["spec"]["template"]["spec"]["containers"][0]["env"]
                if "value" in e
            }
            self.assertIn(
                "research-writer", json.loads(env["AGENTS_CONTROLLER_BLOCKED_SECRETS"])
            )

    def test_rendered_networkpolicies_isolate_bayn_primary_writer(self):
        policies = []
        all_docs = []
        for app, extra in (
            ("argocd/applications/agents", ["--enable-helm"]),
            ("argocd/applications/bayn", []),
            ("argocd/applications/kube-router", []),
        ):
            rendered = subprocess.check_output(
                ["kustomize", "build", *extra, str(ROOT / app)],
                text=True,
            )
            for doc in yaml.safe_load_all(rendered):
                if doc:
                    all_docs.append(doc)
                    if doc.get("kind") == "NetworkPolicy":
                        policies.append(doc)

        # Ensure no workload RBAC or ESO resource reads bayn-db-ca (which contains private ca.key).
        for doc in all_docs:
            self.assertNotIn("bayn-research-writer-ca", doc["metadata"].get("name", ""))
            if doc.get("kind") in ("Role", "ClusterRole"):
                for rule in doc.get("rules") or []:
                    if "secrets" in (rule.get("resources") or []):
                        self.assertNotIn("bayn-db-ca", rule.get("resourceNames") or [])

        bayn_primary = {"cnpg.io/cluster": "bayn-db", "cnpg.io/instanceRole": "primary"}
        bayn_replica = {"cnpg.io/cluster": "bayn-db", "cnpg.io/instanceRole": "replica"}
        gateway_labels = {
            "app.kubernetes.io/name": GATEWAY,
            "app.kubernetes.io/instance": "agents",
        }

        proxy = {"app.kubernetes.io/name": "traefik"}
        self.assertTrue(
            _connection_allowed(policies, "traefik", proxy, "agents", gateway_labels, 8081)
        )
        self.assertFalse(
            _connection_allowed(policies, "traefik", proxy, "agents", gateway_labels, 8080)
        )
        for namespace, labels in [
            ("tengri", {}), ("default", proxy), ("agents", {RUN_LABEL: "run-123"})
        ]:
            self.assertFalse(
                _connection_allowed(policies, namespace, labels, "agents", gateway_labels, 8081)
            )

        # Verify kube-router rollout allow-all does not override gateway, AgentRuns, or bayn-db.
        allow_all = {
            doc["metadata"]["namespace"]: doc
            for doc in policies
            if doc["metadata"]["name"] == "kube-router-rollout-allow-all"
        }
        self.assertFalse(
            _matches_selector(gateway_labels, allow_all["agents"]["spec"]["podSelector"])
        )
        self.assertFalse(
            _matches_selector(
                {RUN_LABEL: "run-1", "agents.proompteng.ai/provider": "agy-ultra"},
                allow_all["agents"]["spec"]["podSelector"],
            )
        )
        self.assertFalse(
            _matches_selector(
                {RUN_LABEL: "run-2"},
                allow_all["synthesis"]["spec"]["podSelector"],
            )
        )
        self.assertFalse(
            _matches_selector(bayn_primary, allow_all["bayn"]["spec"]["podSelector"])
        )
        self.assertFalse(
            _matches_selector(bayn_replica, allow_all["bayn"]["spec"]["podSelector"])
        )
        self.assertNotIn("ingress", allow_all["bayn"]["spec"])
        self.assertNotIn("egress", allow_all["bayn"]["spec"])

        # Positive: exact gateway labels in agents -> bayn-db primary TCP 5432.
        self.assertTrue(
            _connection_allowed(policies, "agents", gateway_labels, "bayn", bayn_primary, 5432)
        )
        # Negative: gateway cannot reach bayn-db replica, non-5432 ports, or other Bayn workloads.
        self.assertFalse(
            _connection_allowed(policies, "agents", gateway_labels, "bayn", bayn_replica, 5432)
        )
        self.assertFalse(
            _connection_allowed(policies, "agents", gateway_labels, "bayn", bayn_primary, 8000)
        )
        self.assertFalse(
            _connection_allowed(policies, "agents", gateway_labels, "bayn", bayn_primary, 9187)
        )
        self.assertFalse(
            _connection_allowed(
                policies, "agents", gateway_labels, "bayn", {"app.kubernetes.io/name": "bayn"}, 8080
            )
        )

        # Negative: partial/wrong labels, wrong namespace, AgentRuns, and other Agents pods cannot reach bayn-db.
        for src_ns, src_labels in (
            ("agents", {"app.kubernetes.io/name": GATEWAY}),
            ("agents", {"app.kubernetes.io/name": GATEWAY, "app.kubernetes.io/instance": "other"}),
            ("synthesis", gateway_labels),
            ("default", gateway_labels),
            ("agents", {RUN_LABEL: "uid-1", "agents.proompteng.ai/provider": "codex"}),
            ("agents", {RUN_LABEL: "uid-2", "agents.proompteng.ai/provider": "google"}),
            ("agents", {RUN_LABEL: "uid-3", "agents.proompteng.ai/provider": "anypi"}),
            ("agents", {RUN_LABEL: "uid-4", "agents.proompteng.ai/provider": "agy-ultra"}),
            ("synthesis", {RUN_LABEL: "uid-5", "agents.proompteng.ai/provider": "codex"}),
            ("agents", {"app.kubernetes.io/name": "agents", "app.kubernetes.io/instance": "agents"}),
            ("agents", {"app.kubernetes.io/name": "agents-controllers", "app.kubernetes.io/instance": "agents"}),
            ("agents", {"app.kubernetes.io/name": "agents-auto-ontology-mcp-gateway", "app.kubernetes.io/instance": "agents"}),
            ("agents", {"app.kubernetes.io/name": "agents-colab-mcp-gateway", "app.kubernetes.io/instance": "agents"}),
            ("agents", {"app.kubernetes.io/name": "agents-shell", "app.kubernetes.io/instance": "agents"}),
            ("agents", {"app.kubernetes.io/name": "agents-observability-query"}),
        ):
            self.assertFalse(
                _connection_allowed(policies, src_ns, src_labels, "bayn", bayn_primary, 5432),
                f"{src_ns}/{src_labels} must not reach bayn-db primary",
            )
            self.assertFalse(
                _connection_allowed(policies, src_ns, src_labels, "bayn", bayn_replica, 5432),
                f"{src_ns}/{src_labels} must not reach bayn-db replica",
            )

        # Primary failover simulation: swapping CNPG primary/replica labels between instances dynamically
        # follows the new primary for the gateway and keeps reader domains on the standby instance.
        for primary_pod, replica_pod in (
            ("bayn-db-1", "bayn-db-2"),
            ("bayn-db-2", "bayn-db-1"),
        ):
            active_primary = {
                "cnpg.io/cluster": "bayn-db",
                "cnpg.io/instanceName": primary_pod,
                "cnpg.io/instanceRole": "primary",
            }
            active_replica = {
                "cnpg.io/cluster": "bayn-db",
                "cnpg.io/instanceName": replica_pod,
                "cnpg.io/instanceRole": "replica",
            }
            self.assertTrue(
                _connection_allowed(policies, "agents", gateway_labels, "bayn", active_primary, 5432)
            )
            self.assertFalse(
                _connection_allowed(policies, "agents", gateway_labels, "bayn", active_replica, 5432)
            )
            self.assertTrue(
                _connection_allowed(
                    policies, "auto-ontology", {"app.kubernetes.io/name": "auto-ontology"}, "bayn", active_replica, 5432
                )
            )
            self.assertFalse(
                _connection_allowed(
                    policies, "auto-ontology", {"app.kubernetes.io/name": "auto-ontology"}, "bayn", active_primary, 5432
                )
            )
            self.assertTrue(
                _connection_allowed(
                    policies, "bayn", {"app.kubernetes.io/name": "bayn-intraday-shadow"}, "bayn", active_replica, 5432
                )
            )
            self.assertFalse(
                _connection_allowed(
                    policies, "bayn", {"app.kubernetes.io/name": "bayn-intraday-shadow"}, "bayn", active_primary, 5432
                )
            )
            self.assertFalse(
                _connection_allowed(
                    policies,
                    "agents",
                    {RUN_LABEL: "uid-4", "agents.proompteng.ai/provider": "agy-ultra"},
                    "bayn",
                    active_primary,
                    5432,
                )
            )
            self.assertFalse(
                _connection_allowed(
                    policies,
                    "agents",
                    {RUN_LABEL: "uid-4", "agents.proompteng.ai/provider": "agy-ultra"},
                    "bayn",
                    active_replica,
                    5432,
                )
            )

        self.assertTrue(
            _connection_allowed(
                policies, "bayn", {"app.kubernetes.io/name": "bayn"}, "bayn", bayn_primary, 5432
            )
        )
        self.assertTrue(
            _connection_allowed(
                policies, "agents", {RUN_LABEL: "uid-4", "agents.proompteng.ai/provider": "agy-ultra"}, "agents", gateway_labels, 8080
            )
        )
        obs_proxy = {"app.kubernetes.io/name": "agents-observability-query"}
        agy_run = {
            RUN_LABEL: "uid-4",
            "agents.proompteng.ai/agent-run": "agy-ultra-run-1",
            "agents.proompteng.ai/provider": "agy-ultra",
        }
        codex_run = {
            RUN_LABEL: "uid-1",
            "agents.proompteng.ai/agent-run": "codex-run-1",
            "agents.proompteng.ai/provider": "codex",
        }
        anypi_run = {
            RUN_LABEL: "uid-3",
            "agents.proompteng.ai/agent-run": "anypi-run-1",
            "agents.proompteng.ai/provider": "anypi",
        }
        retired_google_run = {
            RUN_LABEL: "uid-2",
            "agents.proompteng.ai/agent-run": "google-run-1",
            "agents.proompteng.ai/provider": "google",
        }
        self.assertTrue(_connection_allowed(policies, "agents", agy_run, "agents", obs_proxy, 8080))
        self.assertTrue(_connection_allowed(policies, "agents", codex_run, "agents", obs_proxy, 8080))
        self.assertFalse(_connection_allowed(policies, "agents", anypi_run, "agents", obs_proxy, 8080))
        self.assertFalse(_connection_allowed(policies, "agents", retired_google_run, "agents", obs_proxy, 8080))
        self.assertFalse(
            _connection_allowed(
                policies,
                "agents",
                agy_run,
                "observability",
                {"app.kubernetes.io/instance": "observability-mimir", "app.kubernetes.io/component": "gateway"},
                8080,
            )
        )
        self.assertFalse(
            _connection_allowed(
                policies,
                "agents",
                agy_run,
                "agents",
                {"app.kubernetes.io/name": "agents", "app.kubernetes.io/instance": "agents"},
                80,
            )
        )


if __name__ == "__main__":
    unittest.main()
