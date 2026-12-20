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
    assert set(containers) == {"dashboard"}
    dashboard = containers["dashboard"]
    command = dashboard["command"]
    assert command[:2] == ["orx", "up"]
    assert command[command.index("--host") + 1] == "0.0.0.0"
    assert command[command.index("--port") + 1] == "4791"
    volume = next(
        m["name"] for m in dashboard["volumeMounts"] if m["mountPath"] == "/workspace"
    )
    assert next(v for v in pod["volumes"] if v["name"] == volume)[
        "persistentVolumeClaim"
    ]


def test_private_tailnet_service_has_a_single_ingress_source():
    resources = list(yaml.safe_load_all((ROOT / "workloads.yaml").read_text()))
    svc = next(r for r in resources if r["metadata"]["name"] == "openresearch-private")
    assert svc["spec"]["loadBalancerClass"] == "tailscale"
    assert svc["metadata"]["annotations"]["tailscale.com/tags"] == "tag:private"
    assert svc["spec"]["allocateLoadBalancerNodePorts"] is False
    (port,) = svc["spec"]["ports"]
    assert (port["protocol"], port["port"], port["targetPort"]) == (
        "TCP",
        443,
        "dashboard",
    )
    policies = yaml.safe_load_all((ROOT / "access/networkpolicy.yaml").read_text())
    rules = [
        rule
        for policy in policies
        if policy["spec"]["podSelector"].get("matchLabels", svc["spec"]["selector"])
        == svc["spec"]["selector"]
        for rule in policy["spec"].get("ingress", [])
    ]
    (rule,) = rules
    (source,) = rule["from"]
    assert (
        source["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"]
        == "tailscale"
    )
    labels = source["podSelector"]["matchLabels"]
    assert labels["tailscale.com/parent-resource"] == svc["metadata"]["name"]
    assert labels["tailscale.com/parent-resource-type"] == "svc"
    assert labels["tailscale.com/parent-resource-ns"] == "openresearch"
    assert labels["tailscale.com/managed"] == "true"
    assert rule["ports"] == [{"port": 4791, "protocol": "TCP"}]
