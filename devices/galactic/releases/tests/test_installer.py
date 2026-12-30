import importlib.util
import json
import os
import subprocess
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import call, patch
from urllib.error import HTTPError

spec = importlib.util.spec_from_file_location("installer", Path(__file__).resolve().parents[1] / "installer.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)

SCHEMATIC = "a" * 64
INDEX = "sha256:" + "b" * 64
KATA = "sha256:" + "c" * 64
OTHER = "sha256:" + "d" * 64
REGISTRY = "e" * 64
POD = {"metadata": {"name": "worker", "uid": "uid"}, "spec": {"nodeName": "turin"}}


def asset(arch, request="build", extension=KATA):
    return {
        "msg": "finished building image asset",
        "request_id": request,
        "profile": {
            "Arch": arch,
            "Input": {
                "SystemExtensions": [
                    {"OCIPath": f"/tmp/{arch}-{extension}", "TarballPath": ""},
                    {"OCIPath": "", "TarballPath": f"/tmp/{SCHEMATIC}-true.tar"},
                ]
            },
        },
    }


class InstallerProofTests(TestCase):
    def test_only_two_linux_platforms(self):
        def index(*arches):
            return json.dumps(
                {
                    "schemaVersion": 2,
                    "manifests": [
                        {"platform": {"architecture": arch, "os": "linux"}, "digest": INDEX} for arch in arches
                    ],
                }
            )

        self.assertEqual(set(installer.platforms(index("arm64", "amd64"))), {"amd64", "arm64"})
        for bad in [
            index("amd64"),
            index("arm64", "arm64"),
            index("amd64", "arm64", "amd64"),
            index("amd64", "arm64").replace("linux", "unknown"),
            index("amd64", "arm64").replace(INDEX, "bad"),
        ]:
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "linux/amd64"):
                installer.platforms(bad)

    def test_require_both_builds_and_exact_inputs_for_the_published_request(self):
        publication = {
            "msg": "publishing installer image",
            "request_id": "build",
            "digest": INDEX,
            "schematic": SCHEMATIC,
            "version": installer.VERSION,
        }

        def record(*events):
            return installer.build_record([*events, publication], SCHEMATIC, INDEX, [KATA])

        good = record(asset("amd64"), asset("arm64"))
        self.assertEqual(good["factoryRequestId"], "build")
        self.assertEqual(good["extensionDigests"], [KATA])
        for bad in [asset("amd64"), asset("arm64", request="previous"), asset("arm64", extension=OTHER)]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                record(asset("amd64"), bad)

    def test_wrong_key_rejected(self):
        with patch.object(installer, "get", return_value=b"unexpected key"), self.assertRaisesRegex(ValueError, "key"):
            installer.check_key("http://localhost")

    def test_untrusted_schematic_never_reaches_the_network(self):
        with patch.object(installer, "run") as call, self.assertRaisesRegex(ValueError, "schematic"):
            installer.inputs("../another-target", None)
        call.assert_not_called()

    def test_lookup_distinguishes_missing_tag_from_registry_error(self):
        for code in [404, 401, 500]:
            error = HTTPError("http://localhost", code, "registry error", {}, None)
            with patch.object(installer, "urlopen", side_effect=error):
                if code == 404:
                    self.assertIsNone(installer.manifest("localhost/test", "v1"))
                else:
                    with self.assertRaises(HTTPError):
                        installer.manifest("localhost/test", "v1")


class NucCopyTests(TestCase):
    # Exercise the script sent over SSH with no cluster, registry or port listeners.
    commands = r"""
docker() {
  case "$1" in
    compose) echo "$CONTAINER" ;;
    inspect) echo '{"Ports":{"5000/tcp":null},"Networks":{"bridge":{"IPAddress":"172.22.0.2"}}}' ;;
    run) printf '%s\n' "$*" ;;
    *) exit 3 ;;
  esac
}
ip() { echo "$ROUTE"; }
kubectl() {
  [[ "$*" == *"--context galactic -n talos-image-factory --server=https://$API:6443 --tls-server-name=kubernetes.default.svc"* ]] || exit 4
  case "$*" in
    *"config view"*) echo "$CONFIG" ;;
    *"get pod/worker"*) echo "$POD" ;;
    *"port-forward --address=127.0.0.1 pod/worker :8080")
      echo 'Forwarding from 127.0.0.1:31001 -> 8080'
      exec sleep 10 ;;
    *) exit 5 ;;
  esac
}
curl() { printf 'pinned key'; }
"""

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        factory = self.home / "image-factory"
        factory.mkdir()
        installer.save(factory / "release.json", {"talos": installer.VERSION})

    def invoke(self, action, *args, node="turin", api="100.100.244.190", **env):
        pod = {
            "metadata": {"uid": "uid", "labels": {"app": "talos-image-factory"}},
            "spec": {"nodeName": node},
            "status": {"hostIP": api, "conditions": [{"type": "Ready", "status": "True"}]},
        }
        settings = {
            "HOME": str(self.home),
            "CONTAINER": REGISTRY,
            "ROUTE": '[{"dev":"eno1","prefsrc":"100.100.244.148"}]',
            "CONFIG": '{"clusters":[{"cluster":{}}]}',
            "API": api,
            "POD": json.dumps(pod),
        }
        target = ["worker", "uid", node, installer.sha(b"pinned key")] if action == "stage" else list(args)
        return subprocess.run(
            ["bash", "-s", "--", action, REGISTRY, SCHEMATIC, INDEX, *target],
            env={**os.environ, **settings, **env},
            input=self.commands + (installer.HERE / "copy-installer.sh").read_text(),
            capture_output=True,
            text=True,
            timeout=5,
        )

    def test_both_direct_endpoints_stage_only_the_index_and_signature(self):
        src = f"127.0.0.1:31001/metal-installer/{SCHEMATIC}"
        dst = f"172.22.0.2:5000/image-factory/installers/metal-installer/{SCHEMATIC}"
        signature = INDEX.replace(":", "-") + ".sig"
        for node, ip in [("turin", "100.100.244.190"), ("talos-192-168-1-85", "100.100.244.142")]:
            with self.subTest(node=node):
                result = self.invoke("stage", node=node, api=ip)
                self.assertEqual(result.returncode, 0, result.stderr)
                copies = result.stdout.splitlines()
                self.assertEqual(
                    [c.split()[-2:] for c in copies],
                    [[f"{src}@{INDEX}", f"{dst}@{INDEX}"], [f"{src}:{signature}", f"{dst}:{signature}"]],
                )
                self.assertTrue(all("--no-clobber" in cmd for cmd in copies))
        result = self.invoke("promote", installer.VERSION)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("--no-clobber", result.stdout)
        self.assertEqual(result.stdout.split()[-2:], [f"{dst}@{INDEX}", f"{dst}:{installer.VERSION}"])

    def test_no_copy_on_route_identity_or_version_drift(self):
        for override, expected in [
            ({"ROUTE": '[{"dev":"tailscale0","prefsrc":"100.100.244.148"}]'}, "direct Ethernet"),
            ({"ROUTE": '[{"dev":"eno1","prefsrc":"100.100.244.148","gateway":"100.100.244.129"}]'}, "direct Ethernet"),
            ({"CONFIG": '{"clusters":[{"cluster":{"proxy-url":"https://proxy"}}]}'}, "direct Kubernetes"),
            ({"POD": '{"metadata":{"uid":"replacement"}}'}, "same ready worker"),
            ({"CONTAINER": "f" * 64}, "registry changed"),
            ({"node": "ryzen"}, "Unexpected worker"),
        ]:
            with self.subTest(override=override):
                result = self.invoke("stage", **override)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(expected, result.stderr)
                self.assertEqual(result.stdout, "")
        result = self.invoke("promote", "v1.14.999")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")


class InstallerPublicationTests(TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.out = Path(tmp.name)
        installer.save(
            self.out / "build.json",
            {
                "talosVersion": installer.VERSION,
                "schematic": SCHEMATIC,
                "indexDigest": INDEX,
                "extensionDigests": [KATA],
            },
        )

    def test_signature_for_another_repository_is_rejected(self):
        data = b"index"
        digest = installer.sha(data)
        other = {"identity": {"docker-reference": "registry:5000/other"}, "image": {"docker-manifest-digest": digest}}
        with (
            patch.object(installer, "get", return_value=data),
            patch.object(installer, "platforms", return_value={}),
            patch.object(installer, "run", return_value=json.dumps([{"critical": other}])),
            self.assertRaisesRegex(ValueError, "did not attest"),
        ):
            installer.signed_index("localhost/smoke", SCHEMATIC, digest, self.out)

    def test_changed_release_fails_before_connecting_to_nuc(self):
        with (
            patch.object(installer, "VERSION", "v100.0.0"),
            patch.object(installer, "registry") as registry,
            self.assertRaisesRegex(ValueError, "inputs changed"),
        ):
            installer.publish(SCHEMATIC, self.out, [KATA])
        registry.assert_not_called()

    def test_tag_is_last_and_signature_failure_stops_promotion(self):
        stage = call(
            "stage", REGISTRY, SCHEMATIC, INDEX, "worker", "uid", "turin", installer.RECEIPT["factorySigningKeyDigest"]
        )
        with (
            patch.object(installer, "nuc") as remote,
            patch.object(installer, "signed_index") as check,
            patch("builtins.print"),
        ):
            check.side_effect = ValueError("signature failure")
            with self.assertRaisesRegex(ValueError, "signature failure"):
                installer.transfer(POD, REGISTRY, "nuc", SCHEMATIC, INDEX, self.out)
            check.assert_called_once_with("nuc", SCHEMATIC, INDEX, self.out)
            self.assertEqual(remote.call_args_list, [stage])
            remote.reset_mock()
            check.side_effect = None
            with patch.object(installer, "manifest", side_effect=[None, INDEX]):
                installer.transfer(POD, REGISTRY, "nuc", SCHEMATIC, INDEX, self.out)
            self.assertEqual(
                remote.call_args_list, [stage, call("promote", REGISTRY, SCHEMATIC, INDEX, installer.VERSION)]
            )

    def test_lan_failure_does_not_retry_via_workstation(self):
        with (
            patch.object(installer, "nuc", side_effect=OSError("LAN unavailable")) as remote,
            patch.object(installer, "run") as local,
            patch.object(installer, "signed_index") as check,
            self.assertRaisesRegex(OSError, "LAN unavailable"),
        ):
            installer.transfer(POD, REGISTRY, "nuc", SCHEMATIC, INDEX, self.out)
        remote.assert_called_once()
        local.assert_not_called()
        check.assert_not_called()

    def test_conflict_during_copy_does_not_promote(self):
        with (
            patch.object(installer, "nuc") as remote,
            patch.object(installer, "signed_index"),
            patch.object(installer, "manifest", return_value=OTHER),
            patch("builtins.print"),
            self.assertRaisesRegex(ValueError, "changed"),
        ):
            installer.transfer(POD, REGISTRY, "nuc", SCHEMATIC, INDEX, self.out)
        remote.assert_called_once()
        self.assertEqual(remote.call_args.args[0], "stage")

    def test_existing_publication_never_writes_and_conflicting_digest_fails(self):
        with (
            patch.object(installer, "registry", return_value=nullcontext(("localhost", REGISTRY))),
            patch.object(installer, "manifest", side_effect=[INDEX, OTHER]),
            patch.object(installer, "worker") as worker,
            patch.object(installer, "verify_nuc") as verify,
            patch("builtins.print"),
        ):
            installer.publish(SCHEMATIC, self.out, [KATA])
            verify.assert_called_once_with(SCHEMATIC, INDEX, self.out)
            with self.assertRaisesRegex(ValueError, "refusing to replace"):
                installer.publish(SCHEMATIC, self.out, [KATA])
            worker.assert_not_called()

    def test_missing_tag_stops_before_a_nuc_request(self):
        receipt = installer.RECEIPT["profiles"]["turin"]
        with (
            patch.object(installer, "registry", return_value=nullcontext(("localhost", REGISTRY))),
            patch.object(installer, "manifest", return_value=None),
            patch.object(installer, "get") as get,
            self.assertRaisesRegex(ValueError, "missing"),
        ):
            installer.verify("turin", self.out, receipt["extensionDigests"])
        get.assert_not_called()

    def test_readback_uses_immutable_digest(self):
        with (
            patch.object(installer, "get", return_value=b"wrong index") as get,
            self.assertRaisesRegex(ValueError, "digest mismatch"),
        ):
            installer.verify_nuc(SCHEMATIC, INDEX, self.out)
        get.assert_called_once_with(f"{installer.FACTORY}/v2/metal-installer/{SCHEMATIC}/manifests/{INDEX}")
