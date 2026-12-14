#!/usr/bin/env python3
"""Unit tests for the owner-only Kubernetes CLI Keycloak bootstrap script."""

import importlib.util
from pathlib import Path
import unittest

MODULE_PATH = Path(__file__).resolve().parent / "bootstrap.py"
SPEC = importlib.util.spec_from_file_location("kubernetes_cli_bootstrap", MODULE_PATH)
assert SPEC and SPEC.loader
bootstrap_mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bootstrap_mod)


class LoopbackAndBuildersTest(unittest.TestCase):
    def test_validate_loopback_redirect_uri_accepts_exact_loopback(self):
        self.assertEqual(
            bootstrap_mod.validate_loopback_redirect_uri("http://localhost"),
            "http://localhost",
        )
        self.assertEqual(
            bootstrap_mod.validate_loopback_redirect_uri("http://127.0.0.1/callback"),
            "http://127.0.0.1/callback",
        )
        self.assertEqual(
            bootstrap_mod.validate_loopback_redirect_uri("http://localhost:8000"),
            "http://localhost:8000",
        )

    def test_validate_loopback_redirect_uri_rejects_invalid_targets(self):
        for bad in (
            "https://localhost",
            "https://evil.example/callback",
            "http://localhost/*",
            "http://localhost:8000?foo=bar",
            "http://localhost:8000#frag",
            "http://192.168.1.10:8000",
            "http://user@localhost:8000",
        ):
            with self.subTest(redirect=bad):
                with self.assertRaises(RuntimeError):
                    bootstrap_mod.validate_loopback_redirect_uri(bad)

    def test_cli_client_doc_is_public_s256_pkce_without_secret_or_timeout_overrides(self):
        doc = bootstrap_mod.build_cli_client_doc(
            "kubernetes-cli",
            "http://localhost",
            "flow-123",
            existing_attributes={
                "access.token.lifespan": "99999",
                "client.session.idle.timeout": "99999",
                "client.session.max.lifespan": "99999",
                "client.secret.creation.time": "1700000000",
                "unrelated.attr": "keep",
            },
        )
        self.assertTrue(doc["publicClient"])
        self.assertNotIn("secret", doc)
        self.assertTrue(doc["standardFlowEnabled"])
        self.assertFalse(doc["directAccessGrantsEnabled"])
        self.assertFalse(doc["implicitFlowEnabled"])
        self.assertFalse(doc["serviceAccountsEnabled"])
        self.assertFalse(doc["fullScopeAllowed"])
        self.assertEqual(doc["redirectUris"], ["http://localhost"])
        self.assertEqual(doc["webOrigins"], [])
        self.assertEqual(
            doc["authenticationFlowBindingOverrides"], {"browser": "flow-123"}
        )
        attrs = doc["attributes"]
        self.assertEqual(attrs["pkce.code.challenge.required"], "true")
        self.assertEqual(attrs["pkce.code.challenge.method"], "S256")
        self.assertEqual(attrs["oauth2.device.authorization.grant.enabled"], "false")
        self.assertEqual(attrs["unrelated.attr"], "keep")
        for forbidden in bootstrap_mod.DISALLOWED_TIMEOUT_ATTRIBUTES:
            self.assertNotIn(forbidden, attrs)

    def test_audience_mapper_targets_kubernetes_for_id_and_access_tokens(self):
        mapper = bootstrap_mod.build_audience_mapper_doc("kubernetes")
        self.assertEqual(mapper["protocolMapper"], "oidc-audience-mapper")
        self.assertEqual(mapper["config"]["included.client.audience"], "kubernetes")
        self.assertEqual(mapper["config"]["id.token.claim"], "true")
        self.assertEqual(mapper["config"]["access.token.claim"], "true")

    def test_owner_attribute_condition_uses_exact_negated_username_without_groups(self):
        cfg = bootstrap_mod.build_owner_attribute_config("greg")
        self.assertEqual(
            cfg,
            {
                "attribute_name": "username",
                "attribute_expected_value": "greg",
                "include_group_attributes": "false",
                "not": "true",
                "regex": "false",
            },
        )


class FakeKeycloak:
    """In-memory mock of Keycloak Admin API endpoints used by bootstrap.py."""

    def __init__(self, *, with_idp: bool = True, owner_enabled: bool = True):
        self.next_id = 1
        self.realm = {"realm": "master", "browserFlow": "browser"}
        self.users = [
            {"id": "u-admin", "username": "admin", "enabled": True},
            {"id": "u-greg", "username": "greg", "enabled": owner_enabled},
        ]
        self.client_scopes = {
            name: {
                "id": f"scope-{name}",
                "name": name,
                "protocol": "openid-connect",
                "attributes": {},
            }
            for name in (
                "basic",
                "profile",
                "email",
                "roles",
                "web-origins",
                "organization",
                "offline_access",
            )
        }
        self.default_realm_scope_ids = {
            "scope-basic",
            "scope-profile",
            "scope-email",
            "scope-roles",
            "scope-web-origins",
            "scope-organization",
        }
        self.clients = {
            "c-k8s": {
                "id": "c-k8s",
                "clientId": "kubernetes",
                "enabled": True,
                "publicClient": False,
                "redirectUris": ["https://headlamp.k8s.proompteng.ai/oidc-callback"],
                "attributes": {},
                "authenticationFlowBindingOverrides": {},
            }
        }
        self.client_default_scopes = {"c-k8s": {"scope-basic", "scope-profile", "scope-email"}}
        self.client_optional_scopes = {"c-k8s": {"scope-offline_access"}}
        self.client_mappers = {"c-k8s": []}
        self.flows = {
            "browser": {
                "id": "flow-browser",
                "alias": "browser",
                "topLevel": True,
                "builtIn": True,
            }
        }
        self.flow_executions = {"browser": []}
        self.subflow_parents = {}
        self.configs = {}
        self.idps = {}
        if with_idp:
            self.idps["proompteng"] = {
                "alias": "proompteng",
                "providerId": "oidc",
                "enabled": True,
                "firstBrokerLoginFlowAlias": "proompteng-broker-login",
                "postBrokerLoginFlowAlias": "",
            }

    def _gen_id(self, prefix: str) -> str:
        val = f"{prefix}-{self.next_id}"
        self.next_id += 1
        return val

    def _flattened_executions(self, flow_alias: str, level: int = 0) -> list[dict]:
        result = []
        for entry in self.flow_executions.get(flow_alias, []):
            item = dict(entry)
            item["level"] = level
            result.append(item)
            if item.get("authenticationFlow"):
                result.extend(self._flattened_executions(item["displayName"], level + 1))
        return result

    def request(self, method: str, path: str, token: str = "", data=None, form=None, expected=(200,)):
        assert token == "test-token" or path.endswith("/token")
        parsed = path.split("?", 1)
        route = parsed[0]
        query = {}
        if len(parsed) == 2:
            for pair in parsed[1].split("&"):
                if "=" in pair:
                    k, v = pair.split("=", 1)
                    query[k] = v

        if route == "/admin/realms/master":
            assert method == "GET"
            return dict(self.realm)

        if route == "/admin/realms/master/users":
            assert method == "GET"
            return [u for u in self.users if u["username"] == query.get("username")]

        if route == "/admin/realms/master/client-scopes":
            if method == "GET":
                return [dict(s) for s in self.client_scopes.values()]
            if method == "POST":
                doc = dict(data)
                doc["id"] = self._gen_id("scope")
                self.client_scopes[doc["name"]] = doc
                return None

        if route.startswith("/admin/realms/master/client-scopes/"):
            sid = route.rsplit("/", 1)[1]
            scope = next(s for s in self.client_scopes.values() if s["id"] == sid)
            if method == "GET":
                return dict(scope)
            if method == "PUT":
                self.client_scopes[scope["name"]] = dict(data, id=sid)
                return None

        if route == "/admin/realms/master/default-default-client-scopes":
            return [
                dict(s)
                for s in self.client_scopes.values()
                if s["id"] in self.default_realm_scope_ids
            ]

        if route.startswith("/admin/realms/master/default-default-client-scopes/"):
            sid = route.rsplit("/", 1)[1]
            self.default_realm_scope_ids.discard(sid)
            return None

        if route == "/admin/realms/master/clients":
            if method == "GET":
                cid = query.get("clientId")
                return [
                    dict(c) for c in self.clients.values() if cid is None or c["clientId"] == cid
                ]
            if method == "POST":
                cid = self._gen_id("client")
                doc = dict(data, id=cid)
                self.clients[cid] = doc
                self.client_default_scopes[cid] = set(self.default_realm_scope_ids)
                self.client_optional_scopes[cid] = {"scope-offline_access"}
                self.client_mappers[cid] = []
                return None

        if route.startswith("/admin/realms/master/clients/"):
            parts = route.split("/")
            cid = parts[5]
            if len(parts) == 6:
                if method == "GET":
                    return dict(self.clients[cid])
                if method == "PUT":
                    merged = dict(self.clients[cid])
                    merged_overrides = dict(merged.get("authenticationFlowBindingOverrides") or {})
                    for key, value in (data.get("authenticationFlowBindingOverrides") or {}).items():
                        if value:
                            merged_overrides[key] = value
                        else:
                            merged_overrides.pop(key, None)
                    updated = dict(data, id=cid)
                    updated["authenticationFlowBindingOverrides"] = merged_overrides
                    self.clients[cid] = updated
                    return None
            sub = parts[6]
            if sub == "default-client-scopes":
                if len(parts) == 7 and method == "GET":
                    return [
                        dict(s)
                        for s in self.client_scopes.values()
                        if s["id"] in self.client_default_scopes[cid]
                    ]
                sid = parts[7]
                if method == "PUT":
                    self.client_default_scopes[cid].add(sid)
                    return None
                if method == "DELETE":
                    self.client_default_scopes[cid].discard(sid)
                    return None
            if sub == "optional-client-scopes":
                if len(parts) == 7 and method == "GET":
                    return [
                        dict(s)
                        for s in self.client_scopes.values()
                        if s["id"] in self.client_optional_scopes[cid]
                    ]
                sid = parts[7]
                if method == "PUT":
                    self.client_optional_scopes[cid].add(sid)
                    return None
                if method == "DELETE":
                    self.client_optional_scopes[cid].discard(sid)
                    return None
            if sub == "protocol-mappers" and parts[7] == "models":
                if len(parts) == 8:
                    if method == "GET":
                        return [dict(m) for m in self.client_mappers[cid]]
                    if method == "POST":
                        doc = dict(data, id=self._gen_id("mapper"))
                        self.client_mappers[cid].append(doc)
                        return None
                mid = parts[8]
                if method == "PUT":
                    self.client_mappers[cid] = [
                        dict(data, id=mid) if m["id"] == mid else m
                        for m in self.client_mappers[cid]
                    ]
                    return None
                if method == "DELETE":
                    self.client_mappers[cid] = [
                        m for m in self.client_mappers[cid] if m["id"] != mid
                    ]
                    return None

        if route == "/admin/realms/master/authentication/flows":
            if method == "GET":
                return [dict(f) for f in self.flows.values()]
            if method == "POST":
                doc = dict(data, id=self._gen_id("flow"))
                self.flows[doc["alias"]] = doc
                self.flow_executions[doc["alias"]] = []
                return None

        if route.startswith("/admin/realms/master/authentication/flows/"):
            parts = route.split("/")
            target = parts[6]
            if len(parts) == 7 and method == "DELETE":
                alias = next(a for a, f in self.flows.items() if f["id"] == target)
                # Verify no client or IdP still references this flow.
                for client in self.clients.values():
                    if client.get("authenticationFlowBindingOverrides", {}).get("browser") == target:
                        raise RuntimeError("Flow still referenced by client")
                for idp in self.idps.values():
                    if idp.get("postBrokerLoginFlowAlias") == alias:
                        raise RuntimeError("Flow still referenced by IdP")
                del self.flows[alias]
                self.flow_executions.pop(alias, None)
                return None
            if len(parts) == 8 and parts[7] == "executions":
                if method == "GET":
                    return self._flattened_executions(target)
                if method == "PUT":
                    for entry in self.flow_executions[target]:
                        if entry["id"] == data["id"]:
                            entry["requirement"] = data["requirement"]
                            return None
                    raise RuntimeError("Execution not found")
            if len(parts) == 9 and parts[7] == "executions" and parts[8] == "execution":
                entry = {
                    "id": self._gen_id("exec"),
                    "providerId": data["provider"],
                    "requirement": "DISABLED",
                    "authenticationFlow": False,
                }
                self.flow_executions[target].append(entry)
                return None
            if len(parts) == 9 and parts[7] == "executions" and parts[8] == "flow":
                alias = data["alias"]
                self.flow_executions[alias] = []
                entry = {
                    "id": self._gen_id("exec"),
                    "displayName": alias,
                    "requirement": "DISABLED",
                    "authenticationFlow": True,
                }
                self.flow_executions[target].append(entry)
                return None

        if route.startswith("/admin/realms/master/authentication/executions/") and route.endswith("/config"):
            exec_id = route.split("/")[6]
            cfg_id = self._gen_id("cfg")
            self.configs[cfg_id] = dict(data, id=cfg_id)
            for entries in self.flow_executions.values():
                for entry in entries:
                    if entry["id"] == exec_id:
                        entry["authenticationConfig"] = cfg_id
                        return None
            raise RuntimeError("Execution not found for config")

        if route.startswith("/admin/realms/master/authentication/config/"):
            cfg_id = route.rsplit("/", 1)[1]
            return dict(self.configs[cfg_id])

        if route.startswith("/admin/realms/master/identity-provider/instances/"):
            alias = route.rsplit("/", 1)[1]
            if method == "GET":
                if alias not in self.idps:
                    if 404 in expected:
                        return None
                    raise RuntimeError("404")
                return dict(self.idps[alias])
            if method == "PUT":
                self.idps[alias] = dict(data)
                return None

        raise AssertionError(f"Unhandled request: {method} {route}")


class ReconciliationTest(unittest.TestCase):
    def _run_reconcile(self, fake: FakeKeycloak) -> tuple[str, str]:
        realm_path = "/admin/realms/master"
        token = "test-token"
        bootstrap_mod.reconcile_owner_scope(
            fake.request, realm_path, token, bootstrap_mod.OWNER_SCOPE_NAME
        )
        flow_id = bootstrap_mod.reconcile_browser_flow(
            fake.request, realm_path, token, "kubernetes-cli", "greg"
        )
        cli_id = bootstrap_mod.reconcile_cli_client(
            fake.request,
            realm_path,
            token,
            "kubernetes-cli",
            "kubernetes",
            "http://localhost",
            flow_id,
            bootstrap_mod.OWNER_SCOPE_NAME,
        )
        bootstrap_mod.reconcile_post_broker_flow(
            fake.request,
            realm_path,
            token,
            "greg",
            bootstrap_mod.OWNER_SCOPE_NAME,
            "proompteng",
        )
        bootstrap_mod.verify_reconciled_state(
            fake.request,
            realm_path,
            token,
            "kubernetes-cli",
            cli_id,
            "kubernetes",
            "http://localhost",
            flow_id,
            bootstrap_mod.OWNER_SCOPE_NAME,
            "proompteng",
        )
        return flow_id, cli_id

    def test_idempotent_reconciliation_and_drift_recovery(self):
        fake = FakeKeycloak(with_idp=True)
        flow_id_1, cli_id_1 = self._run_reconcile(fake)
        # Second run must be a no-op on flow IDs and preserve everything.
        flow_id_2, cli_id_2 = self._run_reconcile(fake)
        self.assertEqual(flow_id_1, flow_id_2)
        self.assertEqual(cli_id_1, cli_id_2)
        self.assertEqual(
            fake.idps["proompteng"]["postBrokerLoginFlowAlias"],
            bootstrap_mod.POST_BROKER_FLOW_ALIAS,
        )
        self.assertEqual(fake.realm["browserFlow"], "browser")
        self.assertEqual(
            fake.clients["c-k8s"]["redirectUris"],
            ["https://headlamp.k8s.proompteng.ai/oidc-callback"],
        )

        # Simulate drift on both custom flows; reconciliation must detach, rebuild, and rebind cleanly.
        fake.flow_executions[bootstrap_mod.OWNER_SUBFLOW_ALIAS].pop()
        fake.flow_executions[bootstrap_mod.POST_BROKER_OWNER_SUBFLOW_ALIAS].pop()
        flow_id_3, _ = self._run_reconcile(fake)
        self.assertNotEqual(flow_id_1, flow_id_3)
        self.assertEqual(
            fake.clients[cli_id_1]["authenticationFlowBindingOverrides"]["browser"],
            flow_id_3,
        )
        self.assertEqual(
            fake.idps["proompteng"]["postBrokerLoginFlowAlias"],
            bootstrap_mod.POST_BROKER_FLOW_ALIAS,
        )

    def test_verify_rejects_headlamp_contamination_or_realm_drift(self):
        fake = FakeKeycloak(with_idp=True)
        flow_id, cli_id = self._run_reconcile(fake)

        # Mutate master realm browserFlow -> must fail closed.
        fake.realm["browserFlow"] = bootstrap_mod.BROWSER_FLOW_ALIAS
        with self.assertRaises(RuntimeError):
            bootstrap_mod.verify_reconciled_state(
                fake.request,
                "/admin/realms/master",
                "test-token",
                "kubernetes-cli",
                cli_id,
                "kubernetes",
                "http://localhost",
                flow_id,
                bootstrap_mod.OWNER_SCOPE_NAME,
                "proompteng",
            )
        fake.realm["browserFlow"] = "browser"

        # Leak owner marker scope onto Headlamp client -> must fail closed.
        owner_scope_id = fake.client_scopes[bootstrap_mod.OWNER_SCOPE_NAME]["id"]
        fake.client_default_scopes["c-k8s"].add(owner_scope_id)
        with self.assertRaises(RuntimeError):
            bootstrap_mod.verify_reconciled_state(
                fake.request,
                "/admin/realms/master",
                "test-token",
                "kubernetes-cli",
                cli_id,
                "kubernetes",
                "http://localhost",
                flow_id,
                bootstrap_mod.OWNER_SCOPE_NAME,
                "proompteng",
            )


if __name__ == "__main__":
    unittest.main()
