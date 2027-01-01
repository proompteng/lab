import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import copy_tree
import volumes


class CopyTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.src = Path(tmp.name) / "source"
        self.dst = Path(tmp.name) / "target"
        self.src.mkdir()
        self.dst.mkdir()

    def test_postgres_links_and_corruption(self):
        data = self.src / "pgdata"
        (data / "global").mkdir(parents=True)
        (data / "global/pg_control").write_bytes(b"control")
        (data / "pg_wal").symlink_to("/var/lib/postgresql/wal/pg_wal")
        name = "bayn-db-1"
        before = copy_tree.inventory(self.src, name)
        shutil.copytree(self.src, self.dst, symlinks=True, dirs_exist_ok=True)
        self.assertEqual(copy_tree.inventory(self.dst, name), before)
        (self.dst / "pgdata/global/pg_control").write_bytes(b"changed")
        self.assertNotEqual(copy_tree.inventory(self.dst, name), before)
        with self.assertRaisesRegex(ValueError, "not empty"):
            copy_tree.copy(self.src, self.dst, name)
        (data / "postmaster.pid").touch()
        with self.assertRaisesRegex(ValueError, "running"):
            copy_tree.inventory(self.src, name)

    def test_reject_wrong_ledger_ordinal(self):
        (self.src / "122731676035874920802382025803517750735_2.tigerbeetle").write_bytes(b"data")
        with self.assertRaisesRegex(ValueError, "incorrect ledger"):
            copy_tree.inventory(self.src, "data-ledger-0")

    def test_rdb_and_dotfiles(self):
        (self.src / ".keep").touch()
        name = "valkey-data-rfr-bayn-valkey-0"
        with self.assertRaisesRegex(ValueError, "missing Valkey"):
            copy_tree.inventory(self.src, name)
        (self.src / "dump.rdb").write_bytes(b"payload")
        self.assertIn("rdb", copy_tree.inventory(self.src, name))
        if not shutil.which("gcp") and os.uname().sysname != "Linux":
            self.skipTest("copy pod uses GNU coreutils")
        if shutil.which("gcp"):
            for command in ("cp", "sync"):
                (self.src.parent / command).symlink_to(shutil.which("g" + command))
        with patch.dict("os.environ", PATH=str(self.src.parent) + ":" + os.environ["PATH"]):
            result = copy_tree.copy(self.src, self.dst, name)
        self.assertEqual(result["files"], 2)

    def test_source_always_read_only(self):
        for name in volumes.CLAIMS:
            pod = volumes.job(name)["spec"]["template"]["spec"]
            self.assertFalse(pod["automountServiceAccountToken"])
            self.assertTrue(pod["containers"][0]["volumeMounts"][0]["readOnly"])
            self.assertEqual(
                pod["volumes"][0]["persistentVolumeClaim"], {"claimName": name, "readOnly": True}
            )

    @patch("volumes.kube")
    @patch("volumes.get")
    def test_release_requires_retained_bound_identity(self, get, kube):
        claim = {"metadata": {"name": "bayn-db-1", "uid": "a"}, "spec": {"volumeName": "pv"}}
        spec = {"persistentVolumeReclaimPolicy": "Delete", "claimRef": {"uid": "a"}}
        get.return_value = {"metadata": {"name": "pv"}, "spec": spec}
        with self.assertRaises(RuntimeError):
            volumes.release(claim)
        spec.update(persistentVolumeReclaimPolicy="Retain", claimRef={"uid": "b"})
        with self.assertRaises(RuntimeError):
            volumes.release(claim)
        kube.assert_not_called()
        spec["claimRef"]["uid"] = "a"
        volumes.release(claim)
        self.assertEqual(kube.call_args_list[0].kwargs["body"]["preconditions"], {"uid": "a"})
