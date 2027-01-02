import io
import unittest
from unittest.mock import Mock, patch

from objects import bucket_stats, main, verify_devices, verify_target
from objects_readback import scan


def fingerprint(payload=b"abc", metadata=None, uploads=None):
    client = Mock()
    client.get_bucket_versioning.return_value = {}
    client.list_multipart_uploads.return_value = {"Uploads": uploads}
    client.get_paginator.return_value.paginate.return_value = [
        {"Contents": [{"Key": "one", "Size": 3, "ETag": '"etag"'}]},
        {"Contents": [{"Key": "two", "Size": 3, "ETag": '"etag"'}]},
    ]
    client.get_object.side_effect = [
        {"Body": io.BytesIO(b"abc"), "ContentLength": 3},
        {"Body": io.BytesIO(payload), "ContentLength": 3, "Metadata": metadata},
    ]
    client.get_object_tagging.return_value = {"TagSet": []}
    client.get_object_acl.return_value = {"Owner": {"ID": "existing"}, "Grants": []}
    return scan(client, "cnpg-bayn")


class ObjectChecks(unittest.TestCase):
    def test_reject_nvme_even_on_secondary_devices(self):
        device = {
            "id": 6,
            "devices": "sda",
            "bluestore_bdev_devices": "sda",
            "bluefs_dedicated_db": "0",
            "bluefs_dedicated_wal": "0",
        }
        verify_devices([6], [device])
        for change in (
            {"devices": "nvme0n1", "bluestore_bdev_devices": "nvme0n1"},
            {"devices": "sda,nvme0n1", "bluefs_dedicated_db": "1"},
            {"bluefs_dedicated_wal": "1"},
            {"id": 7},
        ):
            with self.assertRaises(ValueError):
                verify_devices([6], [device | change])

    def test_readback_checks_bytes_and_metadata_on_all_pages(self):
        before = fingerprint()
        self.assertEqual((before["objects"], before["bytes"]), (2, 6))
        self.assertNotEqual(before, fingerprint(payload=b"abd"))
        self.assertNotEqual(before, fingerprint(metadata={"key": "changed"}))
        with self.assertRaises(ValueError):
            fingerprint(payload=b"ab")
        with self.assertRaises(ValueError):
            fingerprint(uploads=[{}])

    def test_checks_all_three_archive_pools_and_the_active_volume_pool(self):
        placement = {
            "index_pool": "objectstore.rgw.buckets.index",
            "data_extra_pool": "objectstore.rgw.buckets.non-ec",
            "storage_classes": {
                "STANDARD": {"data_pool": "objectstore.rgw.buckets.data"}
            },
        }
        zone = [{"key": "default-placement", "val": placement}]
        group = {
            "default_placement": "default-placement",
            "placement_targets": [{"name": "default-placement"}],
        }
        pools = [
            {"pool_name": "objectstore.rgw.buckets." + suffix, "crush_rule": index}
            for index, suffix in enumerate(("index", "non-ec", "data"))
        ] + [{"pool_name": "ssd", "crush_rule": 3}]
        rules = [
            {
                "rule_id": index,
                "steps": [{"op": "take", "item_name": "default~" + device}],
            }
            for index, device in enumerate(("hdd", "hdd", "hdd", "ssd"))
        ]
        verify_target(zone, group, pools, rules)
        for pool in pools:
            original = pool["crush_rule"]
            for wrong in (99, 0 if original == 3 else 3):
                with (
                    self.subTest(pool=pool["pool_name"], rule=wrong),
                    self.assertRaises(ValueError),
                ):
                    broken = [
                        p | {"crush_rule": wrong} if p is pool else p for p in pools
                    ]
                    verify_target(zone, group, broken, rules)
        placement["index_pool"] = "objectstore.rgw.buckets.data"
        with self.assertRaises(ValueError):
            verify_target(zone, group, pools, rules)

    @patch(
        "objects.kube",
        return_value='{"spec":{"bucketName":"cnpg-bayn","storageClassName":"rook-ceph-bucket"},"status":{"phase":"Bound"}}',
    )
    @patch("objects.tools", return_value='{"placement_rule":"other"}')
    def test_reject_bucket_on_other_placement(self, _tools, _kube):
        with self.assertRaisesRegex(ValueError, "unexpected placement"):
            bucket_stats("bayn", "cnpg-bayn-db")

    @patch("objects.subprocess.check_output", return_value="galactic-tailscale")
    @patch("objects.check_storage")
    @patch("objects.bucket_stats")
    @patch("objects.inventory", side_effect=RuntimeError("changed index"))
    def test_live_placement_skips_only_the_frozen_index(
        self, scan_index, stats, storage, _context
    ):
        with patch("sys.argv", ["objects.py", "placement"]), patch("builtins.print"):
            main()
        storage.assert_called_once()
        self.assertEqual(stats.call_count, 2)
        scan_index.assert_not_called()
        for args in ([], ["inventory"]):
            with (
                patch("sys.argv", ["objects.py", *args]),
                self.assertRaisesRegex(RuntimeError, "changed index"),
            ):
                main()


if __name__ == "__main__":
    unittest.main()
