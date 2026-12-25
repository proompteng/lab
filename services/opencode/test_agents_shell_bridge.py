import http.server
import json
import shutil
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
BRIDGE_PATH = REPO_ROOT / "argocd/applications/opencode/agents-shell-bridge.mjs"
OPENCODE_JSON = REPO_ROOT / "argocd/applications/opencode/opencode.json"
OPENCODE_SERVER = REPO_ROOT / "argocd/applications/opencode/server.yaml"
OPENCODE_NETPOL = REPO_ROOT / "argocd/applications/opencode/networkpolicy.yaml"
AGENTS_VALUES = REPO_ROOT / "argocd/applications/agents/values.yaml"


class AgentsShellBridgeTest(unittest.TestCase):
    def test_bridge_forwards_jsonrpc_handles_notifications_and_retries_rotated_token(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            token_file = Path(tmp) / "token"
            token_file.write_text("stale-token\n", encoding="utf-8")
            seen_auth: list[str | None] = []

            class Handler(http.server.BaseHTTPRequestHandler):
                def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                    return

                def do_POST(self) -> None:
                    length = int(self.headers.get("content-length", "0"))
                    body = json.loads(self.rfile.read(length).decode("utf-8"))
                    auth = self.headers.get("authorization")
                    seen_auth.append(auth)

                    if body.get("method") == "notifications/initialized":
                        self.send_response(202)
                        self.end_headers()
                        return

                    if auth == "Bearer stale-token":
                        token_file.write_text("fresh-token\n", encoding="utf-8")
                        self.send_response(401)
                        self.send_header("content-type", "application/json")
                        self.end_headers()
                        self.wfile.write(b'{"error":"invalid_token"}')
                        return

                    if body.get("method") == "tools/call":
                        self.send_response(502)
                        self.end_headers()
                        self.wfile.write(b"upstream unavailable")
                        return

                    reply = json.dumps({"jsonrpc": "2.0", "id": body["id"], "result": {"ok": True}}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(reply)))
                    self.end_headers()
                    self.wfile.write(reply)

            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                stdin_payload = "\n".join(
                    [
                        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}),
                        json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
                        json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {}}),
                    ]
                ) + "\n"
                runtime = shutil.which("bun") or shutil.which("node")
                self.assertIsNotNone(runtime, "expected bun or node in PATH")
                proc = subprocess.run(
                    [runtime, str(BRIDGE_PATH), f"http://127.0.0.1:{port}/mcp", str(token_file)],
                    input=stdin_payload,
                    text=True,
                    capture_output=True,
                    timeout=15,
                    check=False,
                )
            finally:
                server.shutdown()
                server.server_close()

            self.assertEqual(proc.returncode, 0, proc.stderr)
            lines = [json.loads(line) for line in proc.stdout.strip().splitlines()]
            by_id = {entry["id"]: entry for entry in lines}
            self.assertEqual(set(by_id.keys()), {1, 2})
            self.assertEqual(by_id[1]["result"], {"ok": True})
            self.assertEqual(by_id[2]["error"]["code"], -32000)
            self.assertIn("502", by_id[2]["error"]["message"])
            self.assertIn("Bearer stale-token", seen_auth)
            self.assertIn("Bearer fresh-token", seen_auth)

    def test_opencode_and_agents_manifests_wire_projected_deployment_binding(self) -> None:
        config = json.loads(OPENCODE_JSON.read_text(encoding="utf-8"))
        shell_cfg = config["mcp"]["servers"]["agents-shell"]
        self.assertEqual(shell_cfg["type"], "local")
        self.assertEqual(
            shell_cfg["command"],
            [
                "bun",
                "/etc/opencode/agents-shell-bridge.mjs",
                "http://agents-shell.agents.svc.cluster.local/mcp",
                "/var/run/secrets/agents-shell/token",
            ],
        )
        self.assertEqual(shell_cfg["protocol"], "legacy")

        server_yaml = OPENCODE_SERVER.read_text(encoding="utf-8")
        self.assertIn("automountServiceAccountToken: false", server_yaml)
        self.assertIn("audience: https://agents-shell.proompteng.ai/mcp", server_yaml)
        self.assertIn("mountPath: /var/run/secrets/agents-shell", server_yaml)

        netpol_yaml = OPENCODE_NETPOL.read_text(encoding="utf-8")
        self.assertIn("app.kubernetes.io/name: agents-shell", netpol_yaml)

        values_yaml = AGENTS_VALUES.read_text(encoding="utf-8")
        self.assertIn('"opencode":{"opencode":"opencode"}', values_yaml)


if __name__ == "__main__":
    unittest.main()
