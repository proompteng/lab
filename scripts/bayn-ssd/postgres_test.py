import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import postgres as pg


class PostgresHandoff(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.directory = Path(work.name)
        self.cluster = {
            "metadata": {"uid": "cnpg", "annotations": {pg.HIBERNATION: "on"}},
            "spec": {
                "instances": 2,
                "postgresql": {"synchronous": {"method": "any", "number": 1, "dataDurability": "required"}},
                "storage": {"storageClass": "ssd"},
                "walStorage": {"storageClass": "ssd"},
            },
            "status": {"conditions": [{"type": pg.HIBERNATION, "status": "True"}]},
        }
        self.resources = {pg.CLUSTER: self.cluster, "pods": {"items": []}}
        baseline = {"uid": "cnpg", "rows": ["digest"], "claims": {}}
        for name in pg.CLAIMS:
            pod = name.removesuffix("-wal")
            source, target = "old-" + name, "new-" + name
            baseline["claims"][name] = {"uid": source, "pv": source}
            self.resources["pvc/" + name] = {
                "metadata": {
                    "uid": target,
                    "ownerReferences": [{"controller": True, "uid": "cnpg"}],
                    "labels": {
                        "cnpg.io/instanceName": pod,
                        "cnpg.io/pvcRole": "PG_DATA" if name == pod else "PG_WAL",
                    },
                    "annotations": {"cnpg.io/pvcStatus": "ready", "cnpg.io/nodeSerial": pod[-1]},
                },
                "status": {"phase": "Bound"},
                "spec": {"volumeName": target, "storageClassName": "ssd"},
            }
            self.resources["pv/" + source] = {
                "spec": {"claimRef": {"uid": source}, "persistentVolumeReclaimPolicy": "Retain"}
            }
            self.resources["pv/" + target] = {
                "metadata": {"name": target},
                "spec": {
                    "claimRef": {"uid": target},
                    "storageClassName": "ssd",
                    "csi": {"driver": "rook-ceph.rbd.csi.ceph.com", "volumeAttributes": {"pool": "ssd"}},
                },
                "status": {"phase": "Bound"},
            }
            receipt = {
                "source": {"metadata": {"uid": source, "name": name}, "spec": {"volumeName": source}},
                "target": {"metadata": {"name": "bayn-ssd-" + name}, "spec": {"volumeName": target}},
                "proof": {"files": 2, "bytes": 100, "sha256": "1" * 64},
            }
            (self.directory / f"{name}.json").write_text(json.dumps(receipt))
        (self.directory / "postgres-before.json").write_text(json.dumps(baseline))
        self.enterContext(patch.object(pg.subprocess, "check_output", return_value=pg.CONTEXT))
        self.enterContext(patch.object(pg, "get", side_effect=self.resources.__getitem__))
        self.annotate = self.enterContext(patch.object(pg, "annotate"))

    def test_resume_after_completed_copy(self):
        job = {
            "metadata": {"name": "copy-bayn-db-1"},
            "status": {"phase": "Running"},
            "spec": {"volumes": [{"persistentVolumeClaim": {"claimName": "bayn-db-1"}}]},
        }
        self.resources["pods"]["items"].append(job)
        with self.assertRaisesRegex(ValueError, "mounted"):
            pg.main("resume", self.directory)
        self.annotate.assert_not_called()
        job["status"]["phase"] = "Succeeded"
        pg.main("resume", self.directory)
        self.annotate.assert_called_once_with(self.cluster, "cnpg.io/hibernation-")

    def test_wrong_wal_target(self):
        path = self.directory / "bayn-db-2-wal.json"
        receipt = json.loads(path.read_text())
        receipt["target"]["spec"]["volumeName"] = "new-bayn-db-1-wal"
        path.write_text(json.dumps(receipt))
        with self.assertRaisesRegex(ValueError, "target PV"):
            pg.main("resume", self.directory)
        self.annotate.assert_not_called()

    def test_reject_changed_financial_digest(self):
        with patch.object(pg, "online", return_value=["different"]):
            with self.assertRaisesRegex(ValueError, "SQL fingerprints differ"):
                pg.main("verify", self.directory)
        self.annotate.assert_not_called()

    def test_reject_unprotected_source(self):
        self.resources["pv/old-bayn-db-1"]["spec"]["persistentVolumeReclaimPolicy"] = "Delete"
        with self.assertRaisesRegex(ValueError, "unprotected"):
            pg.main("resume", self.directory)
        self.annotate.assert_not_called()

    def test_reject_active_backup(self):
        self.resources["backups.postgresql.cnpg.io"] = {
            "items": [{"spec": {"cluster": {"name": "bayn-db"}}, "status": {"phase": "running"}}],
        }
        with self.assertRaisesRegex(ValueError, "backup"):
            pg.check_quiet("bayn-db-1")
        self.annotate.assert_not_called()
