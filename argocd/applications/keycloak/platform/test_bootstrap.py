import importlib.util
import json
import unittest
from pathlib import Path

PLATFORM_DIR = Path(__file__).resolve().parent


def load_bootstrap():
    spec = importlib.util.spec_from_file_location("platform_bootstrap", PLATFORM_DIR / "bootstrap.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class PlatformBootstrapTest(unittest.TestCase):
    def setUp(self) -> None:
        self.bootstrap = load_bootstrap()
        self.realm = json.loads((PLATFORM_DIR / "realm.json").read_text())

    def test_mcp_clients_preserve_admin_scopes_and_profiles(self) -> None:
        clients = {client["clientId"]: client for client in self.realm["clients"]}
        confidential = clients["mcp-confidential"]
        public = clients["mcp-public"]

        for spec in (confidential, public):
            self.assertFalse(spec["fullScopeAllowed"])
            self.assertIn("agents-shell.read", spec["defaultClientScopes"])
            self.assertIn("agents-shell.write", spec["defaultClientScopes"])
            self.assertIn("agents-shell.admin", spec["defaultClientScopes"])
            self.assertIn("offline_access", spec["defaultClientScopes"])
            self.assertIn("email", spec["defaultClientScopes"])
            self.assertIn("profile", spec["defaultClientScopes"])

        conf_doc = self.bootstrap.build_client_doc(confidential, "s" * 48)
        self.assertFalse(conf_doc["publicClient"])
        self.assertEqual(conf_doc["clientAuthenticatorType"], "client-secret")
        self.assertEqual(conf_doc["attributes"]["pkce.code.challenge.required"], "false")
        self.assertEqual(conf_doc["attributes"]["pkce.code.challenge.method"], "")
        self.assertEqual(conf_doc["attributes"]["access.token.lifespan"], "28800")
        self.assertIn("https://agent.meta.ai/api/hatch/oauth/callback", conf_doc["redirectUris"])
        self.assertIn("https://chatgpt.com/connector_platform_oauth_redirect", conf_doc["redirectUris"])
        self.assertIn("https://chatgpt.com/connector/oauth/*", conf_doc["redirectUris"])
        self.assertIn(
            "https://openwebui.ide-newton.ts.net/oauth/clients/mcp:agents-shell-openwebui/callback",
            conf_doc["redirectUris"],
        )

        pub_doc = self.bootstrap.build_client_doc(public, None)
        self.assertTrue(pub_doc["publicClient"])
        self.assertNotIn("secret", pub_doc)
        self.assertEqual(pub_doc["attributes"]["pkce.code.challenge.required"], "true")
        self.assertEqual(pub_doc["attributes"]["pkce.code.challenge.method"], "S256")
        self.assertIn("https://vertexaisearch.cloud.google.com/oauth-redirect", pub_doc["redirectUris"])
        self.assertIn("https://agent.meta.ai/api/hatch/oauth/callback", pub_doc["redirectUris"])
        self.assertIn("https://muse.ai/api/hatch/oauth/callback", pub_doc["redirectUris"])

    def test_cimd_policy_includes_resource_indicator_allow_list(self) -> None:
        mcp = self.realm["mcp"]
        resources = [r["resourceUrl"] for r in mcp["resources"]]
        self.assertEqual(resources, ["https://agents-shell.proompteng.ai/mcp"])

        profile, policy = self.bootstrap.build_cimd_profile_and_policy(mcp["cimd"], resources)
        self.assertEqual(profile["name"], "platform-mcp-cimd")
        self.assertEqual(policy["name"], "platform-mcp-cimd")
        self.assertEqual(policy["profiles"], ["platform-mcp-cimd"])

        cimd_exec = next(e for e in profile["executors"] if e["executor"] == "client-id-metadata-document")
        cfg = cimd_exec["configuration"]
        self.assertFalse(cfg["cimd-allow-http-scheme"])
        self.assertEqual(cfg["cimd-resource-indicator-allow-list"], ["https://agents-shell.proompteng.ai/mcp"])
        self.assertIn("*.meta.ai", cfg["cimd-allow-permitted-domains"])
        self.assertIn("*.muse.ai", cfg["cimd-allow-permitted-domains"])
        self.assertIn("*.google", cfg["cimd-allow-permitted-domains"])
        self.assertIn("*.google.com", cfg["cimd-allow-permitted-domains"])
        self.assertIn("*.chatgpt.com", cfg["cimd-allow-permitted-domains"])
        self.assertIn("*.oaistatic.com", cfg["cimd-allow-permitted-domains"])
        self.assertIn("*.claude.ai", cfg["cimd-allow-permitted-domains"])
        self.assertIn("*.opencode.ai", cfg["cimd-allow-permitted-domains"])
        self.assertIn("*.ide-newton.ts.net", cfg["cimd-allow-permitted-domains"])
        self.assertIn("127.0.0.1", cfg["cimd-allow-permitted-domains"])
        self.assertIn("localhost", cfg["cimd-allow-permitted-domains"])

        cond_cfg = policy["conditions"][0]["configuration"]
        self.assertIn("*.opencode.ai", cond_cfg["client-id-uri-allow-permitted-domains"])
        self.assertIn("*.ide-newton.ts.net", cond_cfg["client-id-uri-allow-permitted-domains"])
        self.assertNotIn("127.0.0.1", cond_cfg["client-id-uri-allow-permitted-domains"])
        self.assertNotIn("localhost", cond_cfg["client-id-uri-allow-permitted-domains"])

        pkce_exec = next(e for e in profile["executors"] if e["executor"] == "pkce-enforcer")
        self.assertTrue(pkce_exec["configuration"]["auto-configure"])

    def test_retire_legacy_master_mcp_removes_policies_before_profiles_and_clients_before_scopes(self) -> None:
        calls: list[tuple[str, str, object]] = []

        def fake_request(method: str, path: str, token: str = "", data=None, expected=(200,)):
            calls.append((method, path, data))
            if method == "GET" and path == "/admin/realms/master/client-policies/policies":
                return {"policies": [{"name": "agents-shell-cimd"}, {"name": "keep-me"}]}
            if method == "GET" and path == "/admin/realms/master/client-policies/profiles":
                return {"profiles": [{"name": "agents-shell-cimd"}, {"name": "keep-me"}]}
            if method == "GET" and path.startswith("/admin/realms/master/clients?clientId="):
                cid = path.split("=", 1)[1]
                if cid in {"chatgpt-agents-shell", "agents-shell-muse"}:
                    return [{"id": f"id-{cid}", "clientId": cid}]
                return []
            if method == "GET" and path == "/admin/realms/master/client-scopes":
                return [
                    {"id": "s-read", "name": "agents-shell.read"},
                    {"id": "s-write", "name": "agents-shell.write"},
                    {"id": "s-admin", "name": "agents-shell.admin"},
                    {"id": "s-email", "name": "email"},
                ]
            if method == "GET" and path.startswith("/admin/realms/master/users?"):
                return [{"id": "u-chatgpt", "username": "agents-shell-chatgpt"}]
            return None

        self.bootstrap.retire_legacy_master_mcp(fake_request, "tok", self.realm["mcp"]["retireMaster"])

        mutating = [(m, p) for m, p, _ in calls if m != "GET"]
        self.assertEqual(
            mutating,
            [
                ("PUT", "/admin/realms/master/client-policies/policies"),
                ("PUT", "/admin/realms/master/client-policies/profiles"),
                ("DELETE", "/admin/realms/master/clients/id-chatgpt-agents-shell"),
                ("DELETE", "/admin/realms/master/clients/id-agents-shell-muse"),
                ("DELETE", "/admin/realms/master/default-optional-client-scopes/s-read"),
                ("DELETE", "/admin/realms/master/default-default-client-scopes/s-read"),
                ("DELETE", "/admin/realms/master/client-scopes/s-read"),
                ("DELETE", "/admin/realms/master/default-optional-client-scopes/s-write"),
                ("DELETE", "/admin/realms/master/default-default-client-scopes/s-write"),
                ("DELETE", "/admin/realms/master/client-scopes/s-write"),
                ("DELETE", "/admin/realms/master/default-optional-client-scopes/s-admin"),
                ("DELETE", "/admin/realms/master/default-default-client-scopes/s-admin"),
                ("DELETE", "/admin/realms/master/client-scopes/s-admin"),
                ("DELETE", "/admin/realms/master/users/u-chatgpt"),
            ],
        )


if __name__ == "__main__":
    unittest.main()
