"""Render and validate the embedded cloud-init and cross-component wiring."""

import json
import subprocess
from pathlib import Path


def yaml_documents(content: str) -> list[dict]:
    result = subprocess.run(
        ["yq", "-o=json", "-I=0", "."],
        input=content,
        text=True,
        capture_output=True,
        check=True,
    )
    return [json.loads(line) for line in result.stdout.splitlines() if line.strip()]


def main() -> None:
    root = Path(__file__).resolve().parent
    rendered = subprocess.run(
        ["kubectl", "kustomize", str(root)], text=True, capture_output=True, check=True
    ).stdout
    resources = yaml_documents(rendered)
    assert all(item["kind"] != "Namespace" for item in resources)
    assert all(item["metadata"]["namespace"] == "pelican" for item in resources)

    def resource(kind: str, name: str) -> dict:
        return next(
            item
            for item in resources
            if item["kind"] == kind and item["metadata"]["name"] == name
        )

    secret = resource("ExternalSecret", "pelican-bootstrap")["spec"]
    assert secret["refreshPolicy"] == "CreatedOnce"
    assert secret["target"]["creationPolicy"] == "Orphan"
    cloud = yaml_documents(secret["target"]["template"]["data"]["userdata"])[0]
    assert cloud["ssh_pwauth"] is False and cloud["disable_root"] is True
    files = {item["path"]: item for item in cloud["write_files"]}
    wings = yaml_documents(files["/etc/pelican/config.yml"]["content"])[0]
    config = resource("ConfigMap", "pelican-config")["data"]
    assert wings["uuid"] == config["WINGS_NODE_UUID"]
    assert wings["token_id"] == config["WINGS_TOKEN_ID"]
    assert len(wings["token_id"]) == 16
    assert wings["token"] == "{{ .wings_token }}"
    assert wings["docker"]["network"]["network_mtu"] == 1400
    subprocess.run(
        ["bash", "-n"],
        input=files["/usr/local/sbin/install-pelican-wings"]["content"],
        text=True,
        check=True,
    )
    deployment = resource("Deployment", "pelican")["spec"]
    assert deployment["replicas"] == 1 and deployment["strategy"]["type"] == "Recreate"
    pod = deployment["template"]["spec"]
    assert pod["automountServiceAccountToken"] is False
    assert pod["securityContext"]["runAsNonRoot"] is True
    for container in pod["containers"] + pod["initContainers"]:
        assert "@sha256:" in container["image"]
        assert container["securityContext"]["allowPrivilegeEscalation"] is False
    subprocess.run(
        ["sh", "-n"], input=pod["initContainers"][0]["args"][0], text=True, check=True
    )
    for container in pod["containers"]:
        assert all(item["name"] != "ADMIN_PASSWORD" for item in container.get("env", []))
    updater = next(
        item for item in pod["containers"] if item["name"] == "game-auto-updater"
    )
    subprocess.run(["sh", "-n"], input=updater["args"][0], text=True, check=True)
    assert updater["securityContext"]["capabilities"] == {"drop": ["ALL"]}
    bootstrap_cm = next(
        item
        for item in resources
        if item["kind"] == "ConfigMap" and item["metadata"]["name"].startswith("pelican-bootstrap-")
    )
    assert "bootstrap.php" in bootstrap_cm["data"]
    assert "auto-update.php" in bootstrap_cm["data"]
    vm = resource("VirtualMachine", "pelican-wings")["spec"]["template"]["spec"]
    interface = next(
        item for item in vm["domain"]["devices"]["interfaces"] if item["name"] == "default"
    )
    assert interface.get("macAddress"), "The retained guest needs its original network MAC"
    vm_ports = {(p["port"], p["protocol"]) for p in interface.get("ports", [])}
    games_svc = resource("Service", "pelican-games")["spec"]
    assert games_svc["loadBalancerClass"] == "tailscale"
    svc_ports = {(p["port"], p["protocol"]) for p in games_svc.get("ports", [])}
    games_lan_resource = resource("Service", "pelican-games-lan")
    games_lan_annotations = games_lan_resource["metadata"].get("annotations", {})
    assert games_lan_annotations.get("metallb.io/address-pool") == "metallb-ip-pool"
    assert games_lan_annotations.get("metallb.io/loadBalancerIPs") == "100.100.244.184"
    games_lan_svc = games_lan_resource["spec"]
    assert games_lan_svc["type"] == "LoadBalancer"
    assert games_lan_svc["externalTrafficPolicy"] == "Local"
    lan_ports = {(p["port"], p["protocol"]) for p in games_lan_svc.get("ports", [])}
    for required_port in ((2022, "TCP"), (10999, "UDP"), (11000, "UDP"), (34197, "UDP")):
        assert required_port in vm_ports, f"Missing VM port {required_port}"
        assert required_port in svc_ports, f"Missing Service port {required_port}"
        assert required_port in lan_ports, f"Missing LAN Service port {required_port}"
    print(
        f"PASS: {len(resources)} resources; cloud-init/shell, credential parity, persistence and isolation."
    )


if __name__ == "__main__":
    main()
