"""The evidence API cannot serve a substitute for the native dashboard."""

import threading
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib import error, request

import pytest
import yaml

from library import Handler

ROOT = Path(__file__).resolve().parent


def test_evidence_service_is_api_only():
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for path in ("/", "/research/", "/api/projects"):
                with pytest.raises(error.HTTPError) as caught:
                    request.urlopen(
                        f"http://127.0.0.1:{server.server_port}{path}", timeout=3
                    )
                assert caught.value.code == 404
        finally:
            server.shutdown()
            thread.join()


def test_dashboard_uses_upstream_server_and_persistent_storage():
    resources = list(yaml.safe_load_all((ROOT / "workloads.yaml").read_text()))
    deployment = next(
        r
        for r in resources
        if r["kind"] == "Deployment" and r["metadata"]["name"] == "openresearch"
    )
    pod = deployment["spec"]["template"]["spec"]
    assert pod["automountServiceAccountToken"] is False
    containers = {c["name"]: c for c in pod["containers"]}
    dashboard = containers["dashboard"]
    command = dashboard["command"]
    assert command[:2] == ["orx", "up"]
    assert command[command.index("--host") + 1] == "127.0.0.1"
    port = command[command.index("--port") + 1]
    assert f"proxy_pass http://127.0.0.1:{port};" in (ROOT / "nginx.conf").read_text()
    volume = next(
        m["name"] for m in dashboard["volumeMounts"] if m["mountPath"] == "/workspace"
    )
    assert next(v for v in pod["volumes"] if v["name"] == volume)[
        "persistentVolumeClaim"
    ]
    assert all(m["name"] != volume for m in containers["owner-proxy"]["volumeMounts"])
