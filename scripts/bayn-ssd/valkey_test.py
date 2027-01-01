import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import valkey


class ValkeyHandoff(unittest.TestCase):
    def test_expiration_uses_absolute_time(self):
        before = {"expiring": ["a", 100], "durable": ["b", -1]}
        valkey.compare(before, {"durable": ["b", -1]}, 100)
        for changed in (
            {"durable": ["b", -1]},
            {**before, "expiring": ["a", 101]},
            {**before, "durable": ["c", -1]},
            {**before, "new": ["d", -1]},
        ):
            with self.assertRaises(RuntimeError):
                valkey.compare(before, changed, 99)

    def test_wrong_replica_snapshot_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            receipt = {"source": {}, "rdb": {}}
            for i, pod in enumerate(valkey.PODS):
                receipt["source"][pod] = str(i)
                receipt["rdb"][pod] = str(i) * 64
                (root / f"valkey-data-{pod}.json").write_text(json.dumps({
                    "source": {"metadata": {"uid": str(i)}}, "proof": {"rdb": str(i) * 64},
                    "target": {"spec": {"volumeName": f"ssd-{i}"}},
                }))
            self.assertEqual(list(valkey.check_copies(root, receipt).values()), ["ssd-0", "ssd-1"])
            receipt["rdb"][valkey.PODS[0]] = receipt["rdb"][valkey.PODS[1]]
            with self.assertRaises(RuntimeError):
                valkey.check_copies(root, receipt)

    def test_pause_only_changes_owned_annotation_at_observed_version(self):
        resource = {"metadata": {"uid": "original", "resourceVersion": "42"}}
        with patch.object(valkey, "kube") as kube:
            valkey.pause_patch(resource, "timestamp")
            self.assertEqual(json.loads(kube.call_args.args[-1]), {
                "metadata": resource["metadata"],
                "spec": {"podAnnotations": {"buf.red/pause-timestamp": "timestamp"}},
            })


if __name__ == "__main__":
    unittest.main()
