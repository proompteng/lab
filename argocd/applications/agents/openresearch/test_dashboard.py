"""Verify the upstream dashboard and the only path to its unauthenticated terminal."""

from ipaddress import ip_address
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent


def test_direct_dashboard():
    storage, deployment, service, retained = yaml.safe_load_all(
        (ROOT / "workloads.yaml").read_text()
    )
    cache = yaml.safe_load((ROOT.parent / "workspace-cache-daemonset.yaml").read_text())
    wave = "argocd.argoproj.io/sync-wave"
    assert int(deployment["metadata"]["annotations"][wave]) > int(
        cache["metadata"].get("annotations", {}).get(wave, 0)
    )
    pod = deployment["spec"]["template"]["spec"]
    assert pod["securityContext"]["fsGroupChangePolicy"] == "OnRootMismatch"
    assert not pod["automountServiceAccountToken"]
    assert retained["metadata"]["name"] == "research-library"
    assert all(
        v.get("persistentVolumeClaim", {}).get("claimName") != "research-library"
        for v in pod["volumes"]
    )
    (app,) = pod["containers"]
    assert pod["runtimeClassName"] == "nvidia"
    assert pod["nodeSelector"]["kubernetes.io/hostname"] == "turin"
    assert app["resources"]["limits"]["nvidia.com/gpu"] == "1"
    assert app["resources"]["requests"]["nvidia.com/gpu"] == "1"
    assert app["command"][:2] == ["/bin/bash", "-ec"]
    assert app["command"][2].splitlines() == [
        'export LD_LIBRARY_PATH="/usr/local/lib:$LD_LIBRARY_PATH"',
        "bridge=(/usr/local/bin/agents-shell-mcp-bridge http://agents-shell.agents.svc.cluster.local/mcp /var/run/secrets/agents-shell/token)",
        'agy mcp add agents-shell "${bridge[@]}"',
        'codex mcp add agents-shell -- "${bridge[@]}"',
        'exec tini -- "$@"',
    ]
    assert app["command"][3:] == ["--"]
    assert app["readinessProbe"]["httpGet"] == {
        "path": "/api/health",
        "port": "dashboard",
    }
    assert app["readinessProbe"]["timeoutSeconds"] == 12
    assert app["resources"]["limits"]["cpu"] == "8"
    assert app["resources"]["requests"]["memory"] == "4Gi"
    assert app["resources"]["limits"]["memory"] == "12Gi"
    assert {e["name"]: e["value"] for e in app["env"]}["TOKIO_WORKER_THREADS"] == "16"
    assert app["args"] == [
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
    assert service["spec"]["type"] == "ClusterIP"
    (port,) = service["spec"]["ports"]
    assert port["port"] == 4791 and port["protocol"] == "TCP"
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
    assert source["namespaceSelector"]["matchLabels"] == {
        "kubernetes.io/metadata.name": "traefik"
    }
    assert source["podSelector"]["matchLabels"] == {
        "app.kubernetes.io/name": "traefik",
        "app.kubernetes.io/instance": "traefik-traefik",
    }
    assert rule["ports"] == [{"port": 4791, "protocol": "TCP"}]


def test_private_https_listener():
    route, middleware, ingress = yaml.safe_load_all((ROOT / "ingress.yaml").read_text())
    traefik = ROOT.parents[1] / "traefik"
    policy, service = yaml.safe_load_all((traefik / "openresearch.yaml").read_text())
    ports = yaml.safe_load((traefik / "values.yaml").read_text())["ports"]
    host = "openresearch.ide-newton.ts.net"
    assert ingress["spec"]["ingressClassName"] == "tailscale"
    assert ingress["metadata"]["annotations"]["tailscale.com/tags"] == "tag:private"
    assert ingress["spec"]["tls"] == [{"hosts": [host]}]
    (rule,) = ingress["spec"]["rules"]
    assert rule["host"] == host
    (path,) = rule["http"]["paths"]
    assert path["path"] == "/" and path["pathType"] == "Prefix"
    (port,) = service["spec"]["ports"]
    assert path["backend"]["service"] == {
        "name": service["metadata"]["name"],
        "port": {"name": port["name"]},
    }
    assert (
        ingress["metadata"]["namespace"]
        == service["metadata"]["namespace"]
        == "traefik"
    )
    assert service["spec"]["type"] == "ClusterIP"
    assert route["spec"]["entryPoints"] == [port["targetPort"]] == ["webresearch"]
    listener = ports["webresearch"]
    assert not listener["asDefault"] and listener["expose"] == {"default": False}
    assert listener["port"] == port["port"] == 8084
    assert policy["spec"]["podSelector"]["matchLabels"] == service["spec"]["selector"]
    public, private = policy["spec"]["ingress"]
    assert {p["port"] for p in public["ports"]} == {8000, 8080, 8083, 8443, 9100, 9443}
    assert private["ports"] == [{"port": port["port"], "protocol": "TCP"}]
    (peer,) = private["from"]
    assert peer["namespaceSelector"]["matchLabels"] == {
        "kubernetes.io/metadata.name": "tailscale"
    }
    assert peer["podSelector"]["matchLabels"] == {
        "tailscale.com/managed": "true",
        "tailscale.com/parent-resource": ingress["metadata"]["name"],
        "tailscale.com/parent-resource-ns": ingress["metadata"]["namespace"],
        "tailscale.com/parent-resource-type": "ingress",
    }
    (router,) = route["spec"]["routes"]
    assert router["services"] == [{"name": "openresearch", "port": 4791}]
    assert router["middlewares"] == [{"name": middleware["metadata"]["name"]}]
    assert f"Host(`{host}`)" in router["match"]
    assert "Header(`Tailscale-User-Login`, `gregkonush@github`)" in router["match"]
    assert f"Header(`Origin`, `https://{host}`)" in router["match"]
    assert "!HeaderRegexp(`Upgrade`, `.+`)" in router["match"]
    headers = middleware["spec"]["headers"]["customRequestHeaders"]
    assert headers["Origin"] == "http://" + headers["Host"]
    address, port = headers["Host"].split(":")
    assert port == "4791"
    ip = ip_address(address)
    assert ip.is_private and not ip.is_loopback and not ip.is_unspecified


def test_scoped_compute_and_shell_projections_and_network():
    sa, role, binding = yaml.safe_load_all((ROOT / "colab.yaml").read_text())
    _, deployment, *_ = yaml.safe_load_all((ROOT / "workloads.yaml").read_text())
    pod = deployment["spec"]["template"]["spec"]
    assert sa["metadata"]["name"] == pod["serviceAccountName"] == "openresearch-colab"
    assert (
        not sa["automountServiceAccountToken"]
        and not pod["automountServiceAccountToken"]
    )
    assert all(rule["verbs"] == ["get"] for rule in role["rules"])
    assert {r for rule in role["rules"] for r in rule["resources"]} == {
        "pods",
        "replicasets",
        "deployments",
    }
    assert binding["subjects"] == [
        {
            "kind": "ServiceAccount",
            "namespace": "agents",
            "name": "agents-colab-mcp-gateway",
        }
    ]
    projections = {
        v["name"]: v["projected"] for v in pod["volumes"] if "projected" in v
    }
    assert set(projections) == {"colab", "agents-shell"}
    for name, target in [
        ("colab", "agents-colab-mcp"),
        ("agents-shell", "agents-shell"),
    ]:
        audience = (
            "agents.proompteng.ai/colab-mcp"
            if name == "colab"
            else "https://agents-shell.proompteng.ai/mcp"
        )
        assert projections[name] == {
            "defaultMode": 0o440,
            "sources": [
                {
                    "serviceAccountToken": {
                        "audience": audience,
                        "expirationSeconds": 3600,
                        "path": "token",
                    }
                }
            ],
        }
        assert {
            "name": name,
            "mountPath": f"/var/run/secrets/{target}",
            "readOnly": True,
        } in pod["containers"][0]["volumeMounts"]
    assert not any("secret" in v for v in pod["volumes"])
    _, policy = yaml.safe_load_all((ROOT / "access/networkpolicy.yaml").read_text())
    gateway = next(
        p
        for p in yaml.safe_load_all(
            (ROOT.parent / "colab-mcp-networkpolicy.yaml").read_text()
        )
        if p["metadata"]["name"] == "agents-colab-mcp-openresearch"
    )
    shell, _ = yaml.safe_load_all(
        (ROOT.parent / "agents-shell-openwebui-networkpolicy.yaml").read_text()
    )
    assert (
        shell["spec"]["podSelector"]["matchLabels"]["app.kubernetes.io/name"]
        == "agents-shell"
    )

    def peer(name, destination):
        return {
            "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": name}},
            "podSelector": destination["spec"]["podSelector"],
        }

    ports = [{"port": 8080, "protocol": "TCP"}]
    assert policy["spec"]["egress"] == [
        {"to": [peer("agents", dest)], "ports": ports} for dest in (gateway, shell)
    ]
    for dest in (gateway, shell):
        (rule,) = dest["spec"]["ingress"]
        assert rule["ports"] == ports
        assert peer("openresearch", policy) in rule["from"]
    assert gateway["spec"]["ingress"][0]["from"] == [peer("openresearch", policy)]
