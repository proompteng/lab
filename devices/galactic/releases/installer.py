#!/usr/bin/env python3
"""Build on Galactic, publish a signed installer to the NUC, or verify a release."""

import argparse
import hashlib
import ipaddress
import json
import os
import re
import socket
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

HERE = Path(__file__).resolve().parent
RECEIPT = json.loads((HERE / "talos-v1.14.5.json").read_text())
LOCK = json.loads((HERE / "../../nuc/image-factory/release.json").read_text())
FACTORY = RECEIPT["factory"]
VERSION = RECEIPT["talosVersion"]
KUBE = ["kubectl", "--context", "galactic-lan", "-n", "talos-image-factory"]
SSH = ["ssh", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=10"]
ACCEPT = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json"
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
ARCHES = ["amd64", "arm64"]


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(*args, timeout=120):
    return subprocess.check_output(args, timeout=timeout).decode().strip()


def get(url, *, data=None, timeout=60):
    headers = {"Content-Type": "application/yaml"} if data else {"Accept": ACCEPT}
    with urlopen(Request(url, data=data, headers=headers), timeout=timeout) as response:
        return response.read()


def save(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n")


def sha(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


@contextmanager
def forward(command, port):
    # Wait for the forwarding process to own the port before sending any data.
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL) as process:
        try:
            for _ in range(150):
                require(process.poll() is None, "port forward terminated")
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=1):
                        break
                except OSError:
                    time.sleep(0.1)
            else:
                raise TimeoutError("port forward did not start")
            require(process.poll() is None, "port forward failed to bind")
            yield f"127.0.0.1:{port}"
        finally:
            process.terminate()


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def worker():
    pods = json.loads(run(*KUBE, "get", "pods", "-l", "app=talos-image-factory", "-o", "json"))
    ready = [
        pod
        for pod in pods["items"]
        if not pod["metadata"].get("deletionTimestamp")
        and any(c["type"] == "Ready" and c["status"] == "True" for c in pod["status"].get("conditions", []))
    ]
    require(len(ready) == 1, "expected exactly one ready installer worker")
    pod = ready[0]
    node = pod["spec"]["nodeName"]
    require(node in ("turin", "talos-192-168-1-85"), f"unexpected builder {node}")
    print(f"Using {pod['metadata']['name']} on {node}", flush=True)
    port = free_port()
    command = [*KUBE, "port-forward", "--address=127.0.0.1", "pod/" + pod["metadata"]["name"], f"{port}:8080"]
    return pod["metadata"]["name"], forward(command, port)


def registry():
    # The backing Distribution registry has no published port or public credentials.
    address = run(
        *SSH,
        "nuc",
        """cd "$HOME/image-factory" &&
        docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' \
        "$(docker compose --env-file .env ps --status running -q registry)" """,
    )
    ip = ipaddress.IPv4Address(address)
    require(ip.is_private and not ip.is_loopback and not ip.is_link_local, "unexpected NUC registry address")
    port = free_port()
    return forward(
        [*SSH, "-oExitOnForwardFailure=yes", "-oControlPath=none", "-NT", "-L", f"127.0.0.1:{port}:{ip}:5000", "nuc"],
        port,
    )


def check_key(factory):
    public = get(factory + "/oci/cosign/signing-key.pub")
    require(sha(public) == RECEIPT["factorySigningKeyDigest"], "unexpected Image Factory signing key")
    return public


def inputs(schematic, out):
    require(re.fullmatch("[0-9a-f]{64}", schematic), "expected a schematic ID")
    catalog = RECEIPT["catalog"]
    kata = RECEIPT["kataExtension"]
    require(
        VERSION == LOCK["talos"]
        and catalog == LOCK["catalogRepository"] + "@" + LOCK["catalogDigest"]
        and kata == LOCK["kataCatalogEntry"],
        "receipt differs from the release lock",
    )
    for name, ref in [("catalog", catalog), ("kata", kata)]:
        signature = run(
            "cosign",
            "verify",
            "--certificate-identity",
            RECEIPT["signingIdentity"],
            "--certificate-oidc-issuer",
            "https://token.actions.githubusercontent.com",
            ref,
        )
        (out / f"{name}-signature.json").write_text(signature + "\n")
    require(
        run("crane", "digest", LOCK["catalogRepository"] + ":" + VERSION) == LOCK["catalogDigest"],
        "catalog tag changed",
    )
    (out / "factory.pub").write_bytes(check_key(FACTORY))
    yaml = get(f"{FACTORY}/schematics/{schematic}")
    require(sha(yaml) == "sha256:" + schematic, "schematic hash mismatch")
    (out / "schematic.yaml").write_bytes(yaml)
    custom = json.loads(run("yq", "-o=json", ".customization", out / "schematic.yaml"))
    names = custom["systemExtensions"]["officialExtensions"]
    require("proompteng/talos-kata-runtimes" in names, "schematic is missing Kata")
    catalog_entries = json.loads(get(f"{FACTORY}/version/{VERSION}/extensions/official"))
    save(out / "catalog.json", catalog_entries)
    digests = {e["name"]: e["digest"] for e in catalog_entries if e["name"] in names}
    require(
        len(digests) == len(names) and all(DIGEST.fullmatch(d) for d in digests.values()),
        "extensions missing from the factory catalog",
    )
    require(digests["proompteng/talos-kata-runtimes"] == kata.split("@")[-1], "Kata digest mismatch")
    return [digests[name] for name in names]


def platforms(data):
    index = json.loads(data)
    manifests = index["manifests"]
    require(
        index["schemaVersion"] == 2
        and sorted(m["platform"]["architecture"] for m in manifests) == ARCHES
        and all(m["platform"]["os"] == "linux" and DIGEST.fullmatch(m["digest"]) for m in manifests),
        "expected exactly linux/amd64 and linux/arm64",
    )
    return {m["platform"]["architecture"]: m["digest"] for m in manifests}


def signed_index(repo, schematic, digest, out):
    require(DIGEST.fullmatch(digest), "invalid installer digest")
    host, path = repo.split("/", 1)
    data = get(f"http://{host}/v2/{path}/manifests/{digest}")
    require(sha(data) == digest, "index digest mismatch")
    arches = platforms(data)
    # Stock Image Factory signs its private cache locally. Only the GHCR inputs use Rekor.
    signatures = json.loads(
        run(
            "cosign",
            "verify",
            "--allow-http-registry",
            "--key",
            out / "factory.pub",
            "--rekor-threshold=0",
            f"{repo}@{digest}",
        )
    )
    reference = f"registry:5000/image-factory/installers/metal-installer/{schematic}"
    require(
        any(
            s["critical"]["identity"]["docker-reference"] == reference
            and s["critical"]["image"]["docker-manifest-digest"] == digest
            for s in signatures
        ),
        "signer did not attest to this schematic and index",
    )
    (out / "index.json").write_bytes(data)
    save(out / "installer-signature.json", signatures)
    for arch, platform in arches.items():
        config = json.loads(run("crane", "config", "--insecure", f"{repo}@{platform}"))
        require(config["os"] == "linux" and config["architecture"] == arch, f"wrong config for {arch}")
        save(out / f"{arch}-config.json", config)
    return arches


def build_record(events, schematic, digest, extensions):
    published = [
        e
        for e in events
        if e.get("msg") == "publishing installer image"
        and e.get("version") == VERSION
        and e.get("schematic") == schematic
        and e.get("digest") == digest
    ]
    require(published, "worker has no matching publication record")
    request = published[-1]["request_id"]
    complete = []
    for event in events:
        if event.get("request_id") != request or event.get("msg") != "finished building image asset":
            continue
        profile = event["profile"]
        arch = profile["Arch"]
        sources = profile["Input"]["SystemExtensions"]
        actual = [Path(s["OCIPath"]).name for s in sources if s["OCIPath"]]
        expected = [f"{arch}-{d}" for d in extensions]
        require(
            actual == expected
            and [Path(s["TarballPath"]).name for s in sources if s["TarballPath"]] == [schematic + "-true.tar"],
            f"unverified build inputs for {arch}",
        )
        complete.append(arch)
    require(request and sorted(complete) == ARCHES, "missing completed worker proof for both architectures")
    return {
        "talosVersion": VERSION,
        "schematic": schematic,
        "indexDigest": digest,
        "factoryRequestId": request,
        "extensionDigests": extensions,
    }


def proof(pod, schematic, digest, extensions):
    logs = run(*KUBE, "logs", pod, "-c", "image-factory")
    events = [json.loads(line) for line in logs.splitlines() if line.startswith("{")]
    return build_record(events, schematic, digest, extensions)


def build(schematic, out, extensions):
    pod, tunnel = worker()
    with tunnel as address:
        factory = "http://" + address
        check_key(factory)
        response = json.loads(get(factory + "/schematics", data=(out / "schematic.yaml").read_bytes()))
        require(response["id"] == schematic, "worker registered a different schematic")
        start = time.monotonic()
        index = get(f"{factory}/v2/metal-installer/{schematic}/manifests/{VERSION}", timeout=3000)
        elapsed = time.monotonic() - start
        digest = sha(index)
        arches = signed_index(f"{address}/metal-installer/{schematic}", schematic, digest, out)
        record = proof(pod, schematic, digest, extensions)
        save(out / "build.json", {**record, "platforms": arches, "pod": pod, "seconds": round(elapsed, 2)})
    print(f"Worker returned {schematic} in {elapsed:.2f}s: {digest}")


def manifest(repo, tag):
    host, path = repo.split("/", 1)
    url = f"http://{host}/v2/{path}/manifests/{tag}"
    try:
        with urlopen(Request(url, method="HEAD", headers={"Accept": ACCEPT}), timeout=15) as response:
            digest = response.headers["Docker-Content-Digest"]
            require(digest and DIGEST.fullmatch(digest), "missing registry digest")
            return digest
    except HTTPError as error:
        if error.code == 404:
            return None
        raise


def transfer(src, dst, schematic, digest, out):
    # Copy the immutable index (including both children), then its completion signature.
    # The version tag must be the final write, as in stock PublishInstallerIndex.
    signature = digest.replace(":", "-") + ".sig"
    copy = ["crane", "copy", "--insecure", "--no-clobber", "--jobs=4"]
    run(*copy, f"{src}@{digest}", f"{dst}@{digest}", timeout=3600)
    run(*copy, f"{src}:{signature}", f"{dst}:{signature}")
    signed_index(dst, schematic, digest, out)
    # An independent publisher may have completed while we copied the blobs.
    current = manifest(dst, VERSION)
    if current is None:
        run(*copy, f"{dst}@{digest}", f"{dst}:{VERSION}")
    else:
        require(current == digest, f"NUC tag changed during transfer: {current}")
    require(manifest(dst, VERSION) == digest, "NUC tag differs after publication")


def publish(schematic, out, extensions):
    staged = json.loads((out / "build.json").read_text())
    digest = staged["indexDigest"]
    require(
        staged["talosVersion"] == VERSION
        and staged["schematic"] == schematic
        and staged["extensionDigests"] == extensions
        and DIGEST.fullmatch(digest),
        "staged inputs changed",
    )
    with registry() as address:
        dst = f"{address}/image-factory/installers/metal-installer/{schematic}"
        existing = manifest(dst, VERSION)
        require(existing is None or existing == digest, f"refusing to replace existing NUC index {existing}")
        if existing is None:
            pod, tunnel = worker()
            with tunnel as host:
                check_key("http://" + host)
                src = f"{host}/metal-installer/{schematic}"
                record = proof(pod, schematic, digest, extensions)
                require(record["factoryRequestId"] == staged["factoryRequestId"], "worker build changed")
                signed_index(src, schematic, digest, out)
                transfer(src, dst, schematic, digest, out)
    verify_nuc(schematic, digest, out)
    print(f"Verified NUC publication {schematic}: {digest}")


def verify_nuc(schematic, digest, out):
    # Only a digest request is safe on a cache miss. Never ask the NUC to build a version.
    repo = f"{FACTORY.removeprefix('http://')}/metal-installer/{schematic}"
    return signed_index(repo, schematic, digest, out)


def verify(profile, out, extensions):
    receipt = RECEIPT["profiles"][profile]
    schematic = receipt["schematic"]
    digest = receipt["indexDigest"]
    require(
        receipt["factoryRequestId"] and sorted(receipt["extensionDigests"]) == sorted(extensions),
        "resolved extensions differ from the release receipt",
    )
    with registry() as address:
        stored = manifest(f"{address}/image-factory/installers/metal-installer/{schematic}", VERSION)
        require(stored == digest, f"NUC tag missing or changed: {stored}")
    arches = verify_nuc(schematic, digest, out)
    arch = receipt["architecture"]
    require(arches[arch] == receipt["platformDigest"], "platform digest mismatch")
    save(out / "receipt.json", receipt)
    print(f"Verified {profile} ({arch}): {digest}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["build", "publish", "verify"])
    parser.add_argument("target", help="registered schematic ID for build/publish, profile name for verify")
    parser.add_argument("evidence", type=Path, help="private directory outside the checkout")
    args = parser.parse_args()
    os.umask(0o077)
    out = args.evidence.resolve()
    require(not out.is_relative_to(HERE.parents[2]), "keep evidence outside the checkout")
    out.mkdir(parents=True, exist_ok=True)
    if args.action == "verify":
        schematic = RECEIPT["profiles"][args.target]["schematic"]
        verify(args.target, out, inputs(schematic, out))
    else:
        action = build if args.action == "build" else publish
        action(args.target, out, inputs(args.target, out))


if __name__ == "__main__":
    try:
        main()
    except (KeyError, ValueError, OSError, URLError, subprocess.SubprocessError) as error:
        sys.exit(f"error: {error}")
