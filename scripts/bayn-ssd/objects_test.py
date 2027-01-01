import io
import unittest
from unittest.mock import Mock

from objects import verify_devices, verify_target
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

    def test_placement_requires_all_three_pools_and_the_ssd_crush_rule(self):
        placement = {
            "index_pool": "bayn-ssd-rgw:objectstore.bayn-ssd.index",
            "data_extra_pool": "bayn-ssd-rgw:objectstore.bayn-ssd.data.non-ec",
            "storage_classes": {
                "STANDARD": {"data_pool": "bayn-ssd-rgw:objectstore.bayn-ssd.data"}
            },
        }
        zone = [{"key": "bayn-ssd", "val": placement}]
        group = {
            "default_placement": "default-placement",
            "placement_targets": [{"name": "bayn-ssd"}],
        }
        rule = {"steps": [{"op": "take", "item_name": "default~ssd"}]}
        verify_target(zone, group, rule)
        with self.assertRaises(ValueError):
            verify_target(
                zone, group, {"steps": [{"op": "take", "item_name": "default~hdd"}]}
            )
        placement["index_pool"] = "objectstore.rgw.buckets.index"
        with self.assertRaises(ValueError):
            verify_target(zone, group, rule)


if __name__ == "__main__":
    unittest.main()
