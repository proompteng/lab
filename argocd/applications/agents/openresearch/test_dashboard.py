"""Verify the upstream dashboard and the only path to its unauthenticated terminal."""

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent


def test_direct_dashboard():
    storage, deployment, service, retained = yaml.safe_load_all(
        (ROOT / "workloads.yaml").read_text()
    )
    pod = deployment["spec"]["template"]["spec"]
    assert not pod["automountServiceAccountToken"]
    assert retained["metadata"]["name"] == "research-library"
    assert all(
        v.get("persistentVolumeClaim", {}).get("claimName") != "research-library"
        for v in pod["volumes"]
    )
    (app,) = pod["containers"]
    assert app["command"] == [
        "orx",
        "up",
        "--no-browser",
        "--host",
        "0.0.0.0",
        "--port",
        "4791",
    ]
    assert storage["metadata"]["name"] == "research-workspace"
    workspace = next(m for m in app["volumeMounts"] if m["mountPath"] == "/workspace")
    volume = next(v for v in pod["volumes"] if v["name"] == workspace["name"])
    assert volume["persistentVolumeClaim"]["claimName"] == storage["metadata"]["name"]
    assert service["spec"]["selector"] == deployment["spec"]["selector"]["matchLabels"]
    assert service["spec"]["loadBalancerClass"] == "tailscale"
    assert not service["spec"]["allocateLoadBalancerNodePorts"]
    assert service["metadata"]["annotations"]["tailscale.com/tags"] == "tag:private"
    (port,) = service["spec"]["ports"]
    assert port["port"] == 443 and port["protocol"] == "TCP"
    assert app["ports"] == [{"name": port["targetPort"], "containerPort": 4791}]
    default, access = yaml.safe_load_all(
        (ROOT / "access/networkpolicy.yaml").read_text()
    )
    assert default["spec"]["podSelector"] == {}
    assert "Ingress" in default["spec"]["policyTypes"] and not default["spec"].get(
        "ingress"
    )
    assert access["spec"]["podSelector"] == deployment["spec"]["selector"]
    (rule,) = access["spec"]["ingress"]
    (source,) = rule["from"]
    assert (
        source["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"]
        == "tailscale"
    )
    assert source["podSelector"]["matchLabels"] == {
        "tailscale.com/managed": "true",
        "tailscale.com/parent-resource": service["metadata"]["name"],
        "tailscale.com/parent-resource-ns": service["metadata"]["namespace"],
        "tailscale.com/parent-resource-type": "svc",
    }
    assert rule["ports"] == [{"port": 4791, "protocol": "TCP"}]
