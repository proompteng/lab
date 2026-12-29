import importlib.util
import json
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch
from urllib.error import HTTPError

spec = importlib.util.spec_from_file_location("installer", Path(__file__).resolve().parents[1] / "installer.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)

SCHEMATIC = "a" * 64
INDEX = "sha256:" + "b" * 64
KATA = "sha256:" + "c" * 64
OTHER = "sha256:" + "d" * 64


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
        writes = []

        def copy(*command, **kwargs):
            self.assertIn("--no-clobber", command)
            writes.append(command[-1])

        with patch.object(installer, "run", side_effect=copy), patch.object(installer, "signed_index") as check:
            check.side_effect = ValueError("signature failure")
            with self.assertRaisesRegex(ValueError, "signature failure"):
                installer.transfer("staging", "nuc", SCHEMATIC, INDEX, self.out)
            self.assertEqual(writes, [f"nuc@{INDEX}", f"nuc:{INDEX.replace(':', '-')}.sig"])
            check.side_effect = None
            with patch.object(installer, "manifest", side_effect=[None, INDEX]):
                installer.transfer("staging", "nuc", SCHEMATIC, INDEX, self.out)
            self.assertEqual(writes[-1], f"nuc:{installer.VERSION}")

    def test_conflict_during_copy_does_not_promote(self):
        with (
            patch.object(installer, "run") as copy,
            patch.object(installer, "signed_index"),
            patch.object(installer, "manifest", return_value=OTHER),
            self.assertRaisesRegex(ValueError, "changed"),
        ):
            installer.transfer("staging", "nuc", SCHEMATIC, INDEX, self.out)
        self.assertEqual(copy.call_count, 2)

    def test_existing_publication_never_writes_and_conflicting_digest_fails(self):
        with (
            patch.object(installer, "registry", return_value=nullcontext("localhost")),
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
            patch.object(installer, "registry", return_value=nullcontext("localhost")),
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
